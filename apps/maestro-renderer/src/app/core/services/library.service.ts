import { computed, inject, Injectable, signal } from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import {
    LibraryAlbumPreview,
    LibraryIpcChannel,
    LibraryLastScanInfo,
    LibraryFolderValidation,
    LibraryScanStatus,
    LibraryScanStatusEvent,
    StartLibraryScanRequest,
} from '@release-maestro/core'
import { fromEventPattern, map } from 'rxjs'
import { ElectronService } from './electron/electron.service'
import { SettingsService } from '../settings/settings.service'
import { createRendererLogger } from '../logging/logger'

const log = createRendererLogger('library')

/**
 * Cap on retained mosaic previews. The mosaic only ever samples the recent tail,
 * and the main process only replays a bounded tail, so holding a whole library's
 * worth of covers here would buy nothing.
 */
const MOSAIC_ALBUM_LIMIT = 200

/**
 * Renderer-side view of the main-process-owned library scan lifecycle.
 *
 * The main process broadcasts full status snapshots on `library:scan-status`
 * (throttled), so this service just mirrors the latest event into signals.
 * It subscribes eagerly for the whole app lifetime and seeds itself from
 * `library:get-scan-status`. Push events and pulled snapshots are ordered by
 * `(scanId, revision)` — whichever is newer wins, so races between the two can
 * never regress local state.
 */
@Injectable({
    providedIn: 'root',
})
export class LibraryService {
    private electronService = inject(ElectronService)
    private settingsService = inject(SettingsService)

    private readonly scanStatus_ = signal<LibraryScanStatus | null>(null)
    private readonly mosaicAlbums_ = signal<LibraryAlbumPreview[]>([])
    private readonly lastScan_ = signal<LibraryLastScanInfo | null>(null)
    private readonly mosaicAlbumCount_ = signal(0)
    private seenCoverPaths = new Set<string>()

    /** Latest scan status snapshot (null until the first scan of this app session). */
    readonly scanStatus = this.scanStatus_.asReadonly()
    /**
     * Album cover previews of the current/last scan, in arrival order — the most
     * recent {@link MOSAIC_ALBUM_LIMIT} of them (for the mosaic).
     */
    readonly mosaicAlbums = this.mosaicAlbums_.asReadonly()
    /** Total previews received for the current scan; `mosaicAlbums` is its bounded tail. */
    readonly mosaicAlbumCount = this.mosaicAlbumCount_.asReadonly()
    /** Persisted aggregate of the last completed scan. */
    readonly lastScan = this.lastScan_.asReadonly()

    readonly isScanning = computed(() => {
        const phase = this.scanStatus()?.phase
        return phase === 'discovering' || phase === 'reading'
    })
    readonly readProgressPercent = computed(() => {
        const status = this.scanStatus()
        if (!status || status.readTotal === 0) return 0
        return (status.readDone / status.readTotal) * 100
    })

    /** Resolves after the initial snapshot attempt, even if the user needs to retry a scan. */
    readonly synced: Promise<void>

    constructor() {
        if (!this.electronService.isElectron) {
            this.synced = Promise.resolve()
            return
        }

        fromEventPattern<[Electron.IpcRendererEvent, LibraryScanStatusEvent]>(
            handler => this.electronService.ipcRenderer.on(LibraryIpcChannel.scanStatus, handler),
            handler => this.electronService.ipcRenderer.off(LibraryIpcChannel.scanStatus, handler),
        )
            .pipe(
                map(([_event, statusEvent]) => statusEvent),
                takeUntilDestroyed(),
            )
            .subscribe(statusEvent => this.applyStatusEvent(statusEvent))

        this.synced = this.refreshSnapshot()
    }

    async refreshSnapshot(): Promise<void> {
        const snapshot = await this.electronService.ipcRenderer
            .invoke(LibraryIpcChannel.getScanStatus)
            .catch(error => {
                // Folder selection and later scan events remain usable without an initial snapshot.
                log.error('library.scan-status.load.failed', error)
            })
        if (!snapshot) return
        this.lastScan_.set(snapshot.lastScan)
        if (snapshot.status && this.applyStatus(snapshot.status)) {
            // The pulled snapshot is authoritative for this scan: reseed the mosaic
            // from its retained album tail (dedup state included).
            this.seenCoverPaths = new Set(snapshot.albums.map(album => album.coverPath))
            this.mosaicAlbums_.set(snapshot.albums)
            this.mosaicAlbumCount_.set(snapshot.albums.length)
        }
    }

    pickFolders(): Promise<string[] | null> {
        return this.electronService.ipcRenderer.invoke(LibraryIpcChannel.pickFolders)
    }

    validateFolders(paths: string[]): Promise<LibraryFolderValidation[]> {
        return this.electronService.ipcRenderer.invoke(LibraryIpcChannel.validateFolders, { paths })
    }

    /**
     * Start a scan. The returned status is applied right away so callers never
     * observe the *previous* scan's terminal state after this resolves (the first
     * pushed status event may be a throttle-tick away).
     */
    async startScan(
        trigger: StartLibraryScanRequest['trigger'],
        paths?: string[],
    ): Promise<LibraryScanStatus> {
        const status = await this.electronService.ipcRenderer.invoke(LibraryIpcChannel.startScan, {
            trigger,
            paths,
        })
        this.applyStatus(status)
        return status
    }

    cancelScan(): void {
        this.electronService.ipcRenderer.send(LibraryIpcChannel.cancelScan)
    }

    /**
     * Persist the full list of library folders in canonical form. Validation runs
     * in the main process and is advisory: unavailable and nested folders remain
     * configured, while aliases of the same canonical path collapse to one.
     */
    async saveFolders(folders: string[]): Promise<void> {
        const validations = await this.validateFolders(folders)
        const canonicalFolders = [...new Set(validations.map(validation => validation.canonicalPath))]
        // Clearing an established library must not send the user back through onboarding.
        await this.settingsService.patchSettings({
            library: {
                folders: canonicalFolders,
                ...(canonicalFolders.length === 0 ? { onboardingSkipped: true } : {}),
            },
        })
    }

    /** Remember that the user skipped library onboarding (keeps the nudge CTA instead). */
    async setOnboardingSkipped(): Promise<void> {
        await this.settingsService.patchSettings({ library: { onboardingSkipped: true } })
    }

    /**
     * Apply a status if it is strictly newer than the current one. Returns whether
     * it was applied. Moving to a *different* scan resets the mosaic exactly once.
     *
     * Re-applying an already-known `(scanId, revision)` is skipped rather than
     * re-`set` with an equal-but-fresh object: `revision` covers every mutation, so
     * an equal one carries no news, and writing it would wake every reader — an
     * effect that pulls a snapshot would then loop on its own writes.
     */
    private applyStatus(incoming: LibraryScanStatus): boolean {
        const current = this.scanStatus_()
        if (current) {
            if (incoming.scanId < current.scanId) return false
            if (incoming.scanId === current.scanId && incoming.revision <= current.revision) return false
        }
        if (!current || current.scanId !== incoming.scanId) {
            this.seenCoverPaths = new Set()
            this.mosaicAlbums_.set([])
            this.mosaicAlbumCount_.set(0)
        }
        this.scanStatus_.set(incoming)
        return true
    }

    private applyStatusEvent(statusEvent: LibraryScanStatusEvent): void {
        this.applyStatus(statusEvent.status)

        // Album deltas are safe to merge whenever they belong to the scan we are
        // showing — cover-path dedup makes replays idempotent.
        const current = this.scanStatus_()
        if (!current || current.scanId !== statusEvent.status.scanId) return
        const additions = statusEvent.newAlbums.filter(album => !this.seenCoverPaths.has(album.coverPath))
        if (additions.length === 0) return
        const retained = [...this.mosaicAlbums_(), ...additions].slice(-MOSAIC_ALBUM_LIMIT)
        // Dedup tracks the retained tail: only that tail is ever replayed to us, so
        // there is nothing older left to guard against — and the set stays bounded.
        this.seenCoverPaths = new Set(retained.map(album => album.coverPath))
        this.mosaicAlbums_.set(retained)
        this.mosaicAlbumCount_.update(count => count + additions.length)
    }
}
