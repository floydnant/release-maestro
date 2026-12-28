import { computed, inject, Injectable } from '@angular/core'
import { toSignal } from '@angular/core/rxjs-interop'
import type {
    LibraryFolderValidation,
    LibraryScanSnapshot,
    LibraryScanStatus,
    LibraryScanStatusEvent,
    StartLibraryScanRequest,
} from '@release-maestro/core'
import { EMPTY, merge, scan, Subject } from 'rxjs'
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

interface ScanState extends LibraryScanSnapshot {
    albumCount: number
}

type ScanReply = LibraryScanSnapshot | { status: LibraryScanStatus }

function emptyScanState(): ScanState {
    return { status: null, albums: [], albumCount: 0, lastScan: null }
}

/** Main owns the scan. The renderer orders replies and broadcasts by scan ID and revision (ADR 0001). */
@Injectable({
    providedIn: 'root',
})
export class LibraryService {
    private electronService = inject(ElectronService)
    private settingsService = inject(SettingsService)

    private readonly scanReplies$ = new Subject<ScanReply>()
    private readonly state = toSignal(
        merge(
            this.electronService.isElectron ? this.electronService.api.scanStatus$ : EMPTY,
            this.scanReplies$,
        ).pipe(scan(reduceScanState, emptyScanState())),
        { initialValue: emptyScanState() },
    )

    /** Latest status, or null until the first scan of this session. */
    readonly scanStatus = computed(() => this.state().status)
    /** Recent covers in arrival order, bounded even on a large initial import. */
    readonly mosaicAlbums = computed(() => this.state().albums)
    readonly mosaicAlbumCount = computed(() => this.state().albumCount)
    /** Persisted aggregate of the last completed scan. */
    readonly lastScan = computed(() => this.state().lastScan)

    readonly isScanning = computed(() => {
        const phase = this.scanStatus()?.phase
        return phase === 'discovering' || phase === 'reading'
    })
    readonly readProgressPercent = computed(() => {
        const status = this.scanStatus()
        if (!status || status.readTotal === 0) return 0
        return (status.readDone / status.readTotal) * 100
    })

    // Keep this after toSignal so the listener is in place before we request the snapshot.
    readonly synced = this.electronService.isElectron ? this.refreshSnapshot() : Promise.resolve()

    async refreshSnapshot(): Promise<void> {
        const snapshot = await this.electronService.api.getScanStatus().catch(error => {
            // Folder selection and later scan events remain usable without an initial snapshot.
            log.error('library.scan-status.load.failed', error)
        })
        if (snapshot) this.scanReplies$.next(snapshot)
    }

    pickFolders(): Promise<string[] | null> {
        return this.electronService.api.pickFolders()
    }

    validateFolders(paths: string[]): Promise<LibraryFolderValidation[]> {
        return this.electronService.api.validateFolders({ paths })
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
        const status = await this.electronService.api.startScan({
            trigger,
            paths,
        })
        this.scanReplies$.next({ status })
        return status
    }

    cancelScan(): void {
        this.electronService.api.cancelScan()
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
}

function reduceScanState(state: ScanState, update: ScanReply | LibraryScanStatusEvent): ScanState {
    const current = state.status
    const incoming = update.status
    const isNewer =
        incoming !== null &&
        (!current ||
            incoming.scanId > current.scanId ||
            (incoming.scanId === current.scanId && incoming.revision > current.revision))

    if ('albums' in update) {
        // Only a newer snapshot can replace the mosaic. The persisted summary is independent.
        if (isNewer) return { ...update, albumCount: update.albums.length }
        return state.lastScan === update.lastScan ? state : { ...state, lastScan: update.lastScan }
    }

    if (isNewer) {
        state =
            current?.scanId === incoming.scanId
                ? { ...state, status: incoming }
                : { ...state, status: incoming, albums: [], albumCount: 0 }
    }

    // A late broadcast can still carry unseen covers for the current scan.
    if (
        !('newAlbums' in update) ||
        update.status.scanId !== state.status?.scanId ||
        !update.newAlbums.length
    ) {
        return state
    }

    const seen = new Set(state.albums.map(album => album.coverUrl))
    const additions = update.newAlbums.filter(album => !seen.has(album.coverUrl))
    if (!additions.length) return state
    return {
        ...state,
        albums: [...state.albums, ...additions].slice(-MOSAIC_ALBUM_LIMIT),
        albumCount: state.albumCount + additions.length,
    }
}
