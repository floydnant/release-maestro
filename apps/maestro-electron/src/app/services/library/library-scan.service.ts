import { ApplicationError } from '@release-maestro/core'
import { coverArtUrl } from '../../cover-art-url'
import {
    LibraryAlbumPreview,
    LibraryLastScanInfo,
    LibraryScanFailureStage,
    LibraryScanFileFailure,
    LibraryScanOutcome,
    LibraryScanSnapshot,
    LibraryScanStatus,
    LibraryScanTerminalError,
    LibraryScanTerminalResult,
    LibraryScanTrigger,
    type MetadataErrorCode,
    metadataErrorCodes,
    ipcOperations,
    toRendererEmitter,
} from '@release-maestro/core'
import { BrowserWindow } from 'electron'
import { PROVIDER_DESTROY } from '../../utils/dependency-injection.util'
import { PersistentStore } from '../../utils/persistent-store.util'
import { SettingsBackendService } from '../settings.backend.service'
import { createMainLogger, scanContext } from '../../logging/logger'
import { LibraryFoldersService } from './library-folders.service'
import { LibraryBackendService } from './library.backend.service'

/** How often (at most) scan-status snapshots are pushed to the renderer. */
const BROADCAST_INTERVAL_MS = 200
/**
 * Album previews retained for late-mounting UI reseeds (`get-scan-status`). Only
 * this bounded tail is kept — a full library's worth of previews must not be held
 * in memory for the lifetime of the scan.
 */
const SNAPSHOT_ALBUM_LIMIT = 200
/** Cap on per-file failure *details*; the failure counts always stay exact. */
const FAILURE_DETAIL_LIMIT = 1_000
const log = createMainLogger('library-scan')

export interface LibraryScanState extends Record<string, unknown> {
    lastScan?: LibraryLastScanInfo | null
}

/**
 * Main-process owner of the library scan lifecycle.
 *
 * Exactly one scan runs at a time: a background startup rescan attaches to the
 * scan in flight, while a user-initiated one takes over (see `startScan`).
 * Status is kept as a full snapshot and broadcast to all windows on a dirty-flag
 * throttle; `revision` orders snapshots within a scan so pushes and pulls can
 * race safely. Only the album cover previews for the import mosaic are
 * delta-shaped (`newAlbums`).
 *
 * Folders are validated here — the scan boundary — regardless of what the renderer
 * checked, but an unreachable folder does not stop the scan: it is simply dropped
 * from the walk, and everything under it reconciles to missing like any other
 * file the scan did not see (see ADR 0003).
 */
export class LibraryScanService {
    private status: LibraryScanStatus | null = null
    private abortController: AbortController | null = null
    private scanIdCounter = 0

    /** Cover paths already emitted this scan. Paths only, so dedup stays cheap on huge libraries. */
    private seenCoverPaths = new Set<string>()
    /** Bounded tail of the most recent previews, kept for `getSnapshot` reseeds. */
    private recentAlbums: LibraryAlbumPreview[] = []
    private pendingNewAlbums: LibraryAlbumPreview[] = []
    private dirty = false
    private broadcastTimer: NodeJS.Timeout | null = null
    /** Resolves when the running scan reaches a terminal state; see `startScan`. */
    private scanSettled: Promise<void> = Promise.resolve()
    /** Serializes starts, so a takeover can never race a concurrent start into two live scans. */
    private startChain: Promise<unknown> = Promise.resolve()
    private stopping = false

    constructor(
        private readonly library: LibraryBackendService,
        private readonly settings: SettingsBackendService,
        private readonly folders: LibraryFoldersService,
        /**
         * Main-owned scan state lives in its own conf file, and in the *data* dir
         * (not config): it's derived state that rides along with the database, not
         * user configuration. Its own file also keeps it safe from the renderer
         * replacing the whole `settings` store on `set-settings`. Wired in di.ts.
         */
        private readonly stateStore: PersistentStore<LibraryScanState>,
    ) {
        log.debug('library.scan-state.loaded')
    }

    get isScanning(): boolean {
        return this.status?.phase === 'discovering' || this.status?.phase === 'reading'
    }

    [PROVIDER_DESTROY](): Promise<void> {
        this.stopping = true
        this.cancel()
        return this.scanSettled
    }

    /**
     * Start a scan of the configured library folders (or the explicit `paths` override).
     *
     * Starts are serialized: only one may be setting up at a time, so a takeover can
     * never leave two scans running.
     */
    startScan(trigger: LibraryScanTrigger, paths?: string[]): Promise<LibraryScanStatus> {
        const started = this.startChain.then(() => this.startScanExclusive(trigger, paths))
        this.startChain = started.catch(() => undefined)
        return started
    }

    private async startScanExclusive(
        trigger: LibraryScanTrigger,
        paths?: string[],
    ): Promise<LibraryScanStatus> {
        if (this.status && this.isScanning) {
            // The background startup rescan has no intent of its own: it attaches to
            // whatever is already in flight rather than disturbing it.
            if (trigger === 'startup') return this.status
            // A user-initiated scan does: the folders it means to scan may have been
            // saved a moment ago, which the running scan knows nothing about. Take
            // over — cancel it and wait for it to unwind before starting fresh.
            this.cancel()
            await this.scanSettled
        }

        // A queued takeover can resume after shutdown has cancelled the previous scan.
        if (this.stopping)
            throw new ApplicationError('LIBRARY_SCAN_STOPPING', 'Library scan service is shutting down')

        const configuredFolders = paths ?? this.settings.getSettings().library?.folders ?? []
        const status = this.newStatus(trigger, configuredFolders)
        this.status = status
        if (configuredFolders.length === 0) {
            // Nothing configured: stay idle. Deliberately no scan and no
            // reconciliation — an empty selection must never mark songs missing.
            return status
        }

        log.info('library.scan.started', {
            scanId: status.scanId,
            trigger,
            folderCount: configuredFolders.length,
        })

        return scanContext.run(status.scanId, () => this.runScan(status, configuredFolders))
    }

    private async runScan(status: LibraryScanStatus, configuredFolders: string[]) {
        // Assigned before the first await: `isScanning` already reports this scan, so
        // a Cancel arriving during validation has to reach *this* scan's controller.
        this.abortController = new AbortController()
        const { signal } = this.abortController

        const validations = await this.folders.validate(configuredFolders)
        if (signal.aborted) {
            this.finishScan(status, 'cancelled', {
                failures: [],
                discoveryFailureCount: 0,
                readFailureCount: 0,
                missing: 0,
                error: null,
            })
            // Nothing is broadcasting yet; push the terminal status out anyway.
            this.finishBroadcasting()
            return status
        }

        // Canonical folders, minus duplicates, folders nested under another folder
        // (scanning both would be redundant), and folders we cannot reach.
        const scannedFolders = validations
            .filter(validation => validation.available && validation.nestedUnder === undefined)
            .map(validation => validation.canonicalPath)
        // Unreachable folders are reported, not fatal: the scan walks what it can and
        // the rest reconciles to missing. `scannedFolders` may legitimately be empty
        // — that scan discovers nothing and marks the whole library missing, which
        // is the honest answer when no configured folder is reachable.
        status.scannedFolders = scannedFolders
        status.unavailableFolders = validations
            .filter(validation => !validation.available)
            .map(validation => validation.path)
        this.touch(status)

        this.seenCoverPaths.clear()
        this.recentAlbums = []
        this.pendingNewAlbums = []
        this.startBroadcasting()

        let markSettled = (): void => undefined
        this.scanSettled = new Promise<void>(resolve => (markSettled = resolve))

        /** Failures before the deep-read phase starts are discovery failures. */
        let failureStage: LibraryScanFailureStage = 'discovery'
        const failures: LibraryScanFileFailure[] = []
        let discoveryFailureCount = 0
        let readFailureCount = 0
        const readCodes = new Map<MetadataErrorCode, number>()

        // A cancelled first scan leaves discovery rows behind. Only a completed
        // scan ends the initial import, even if it took several attempts.
        this.library
            .scan(scannedFolders, signal, this.stateStore.get('lastScan') == null, status.unavailableFolders)
            .subscribe({
                next: update => {
                    switch (update.phase) {
                        case 'discovery':
                            status.discovered = update.discovered
                            status.new = update.new
                            status.changed = update.changed
                            status.unchanged = update.unchanged
                            break
                        case 'started':
                            failureStage = 'read'
                            status.phase = 'reading'
                            status.readTotal = update.total
                            status.refreshTotal = update.refreshTotal
                            break
                        case 'progress':
                            status.readDone = update.done
                            break
                        case 'item':
                            status.imported += 1
                            if (update.metadata.coverPath !== update.metadata.coverError?.path) {
                                this.collectAlbumPreview(update.metadata)
                            }
                            break
                        case 'normalization':
                            status.normalizationIssues = update.normalizationIssues
                            break
                        case 'coverError':
                            status.coverFailureCount += 1
                            if (failures.length < FAILURE_DETAIL_LIMIT) {
                                failures.push({ stage: 'cover', path: update.path, message: update.error })
                            }
                            break
                        case 'itemError':
                            if (failureStage === 'discovery') discoveryFailureCount += 1
                            else {
                                readFailureCount += 1
                                if (update.code && metadataErrorCodes.includes(update.code))
                                    readCodes.set(update.code, (readCodes.get(update.code) ?? 0) + 1)
                            }
                            status.failedFiles += 1
                            if (failures.length < FAILURE_DETAIL_LIMIT) {
                                failures.push({
                                    stage: failureStage,
                                    path: update.path,
                                    ...(update.code !== undefined ? { code: update.code } : {}),
                                    message: update.error,
                                })
                            }
                            break
                        case 'completed': {
                            // Count known failures across the whole scan, even after the UI detail cap.
                            for (const [errorCode, count] of readCodes)
                                log.info('library.scan.read-errors', {
                                    scanId: status.scanId,
                                    errorCode,
                                    count,
                                })
                            // Move matching can reclassify newly discovered paths after deep read.
                            status.new = update.new ?? status.new
                            status.changed = update.changed ?? status.changed
                            status.unchanged = update.unchanged ?? status.unchanged
                            this.finishScan(status, 'completed', {
                                failures,
                                discoveryFailureCount,
                                readFailureCount,
                                missing: update.missing ?? 0,
                                artworkOnly: update.artworkOnly,
                                moves: update.moves,
                                error: null,
                            })
                            this.stateStore.set('lastScan', {
                                refreshTotal: status.refreshTotal,
                                coverFailureCount: status.coverFailureCount,
                                count: update.count,
                                total: update.total,
                                unchanged: update.unchanged,
                                changed: update.changed,
                                new: update.new,
                                missing: update.missing,
                                errors: status.failedFiles,
                                finishedAt: status.finishedAt as number,
                                scannedFolders: status.scannedFolders,
                                normalizationIssues: status.normalizationIssues,
                            })
                            break
                        }
                        case 'error':
                            // Stream-level error update; the observable terminates right after.
                            break
                    }
                    this.touch(status)
                },
                error: err => {
                    // An aborted deep read surfaces as a stream error — report it as a cancellation.
                    const outcome: LibraryScanOutcome = signal.aborted ? 'cancelled' : 'failed'
                    this.finishScan(status, outcome, {
                        cause: err,
                        failures,
                        discoveryFailureCount,
                        readFailureCount,
                        missing: 0,
                        error:
                            outcome === 'failed'
                                ? {
                                      code: 'SCAN_ERROR',
                                      message: err instanceof Error ? err.message : String(err),
                                  }
                                : null,
                    })
                    this.finishBroadcasting()
                    markSettled()
                },
                complete: () => {
                    // An aborted scan completes without a `completed` update.
                    if (status.terminal === null) {
                        const outcome: LibraryScanOutcome = signal.aborted ? 'cancelled' : 'failed'
                        this.finishScan(status, outcome, {
                            failures,
                            discoveryFailureCount,
                            readFailureCount,
                            missing: 0,
                            error:
                                outcome === 'failed'
                                    ? { code: 'SCAN_ERROR', message: 'The scan ended unexpectedly' }
                                    : null,
                        })
                    }
                    this.finishBroadcasting()
                    markSettled()
                },
            })

        return status
    }

    cancel(): void {
        this.abortController?.abort()
    }

    getSnapshot(): LibraryScanSnapshot {
        return {
            status: this.status,
            albums: [...this.recentAlbums],
            lastScan: this.stateStore.get('lastScan') ?? null,
        }
    }

    private newStatus(trigger: LibraryScanTrigger, scannedFolders: string[]): LibraryScanStatus {
        return {
            scanId: ++this.scanIdCounter,
            revision: 0,
            trigger,
            phase: scannedFolders.length === 0 ? 'idle' : 'discovering',
            scannedFolders,
            unavailableFolders: [],
            startedAt: Date.now(),
            finishedAt: null,
            discovered: 0,
            new: 0,
            changed: 0,
            unchanged: 0,
            readDone: 0,
            readTotal: 0,
            refreshTotal: 0,
            imported: 0,
            failedFiles: 0,
            coverFailureCount: 0,
            normalizationIssues: 0,
            terminal: null,
        }
    }

    private finishScan(
        status: LibraryScanStatus,
        outcome: LibraryScanOutcome,
        details: {
            failures: LibraryScanFileFailure[]
            discoveryFailureCount: number
            readFailureCount: number
            missing: number
            artworkOnly?: number
            moves?: number
            cause?: unknown
            error: LibraryScanTerminalError | null
        },
    ): void {
        status.phase = outcome
        status.finishedAt = Date.now()
        const terminal: LibraryScanTerminalResult = {
            outcome,
            scanId: status.scanId,
            trigger: status.trigger,
            scannedFolders: status.scannedFolders,
            startedAt: status.startedAt,
            finishedAt: status.finishedAt,
            discovered: status.discovered,
            new: status.new,
            changed: status.changed,
            unchanged: status.unchanged,
            missing: details.missing,
            unavailableFolders: status.unavailableFolders,
            readTotal: status.readTotal,
            readsAttempted: status.readDone,
            refreshTotal: status.refreshTotal,
            imported: status.imported,
            artworkOnly: details.artworkOnly,
            discoveryFailureCount: details.discoveryFailureCount,
            readFailureCount: details.readFailureCount,
            coverFailureCount: status.coverFailureCount,
            failures: details.failures,
            failuresTruncated:
                details.discoveryFailureCount + details.readFailureCount + status.coverFailureCount >
                details.failures.length,
            normalizationIssues: status.normalizationIssues,
            error: details.error,
        }
        status.terminal = terminal
        const logFields = {
            scanId: status.scanId,
            trigger: status.trigger,
            outcome,
            durationMs: status.finishedAt - status.startedAt,
            discovered: status.discovered,
            imported: status.imported,
            failedFiles: status.failedFiles,
            new: status.new,
            changed: status.changed,
            unchanged: status.unchanged,
            missing: details.missing,
            refreshTotal: status.refreshTotal,
            artworkOnly: details.artworkOnly ?? null,
            moves: details.moves ?? 0,
            discoveryFailureCount: details.discoveryFailureCount,
            readFailureCount: details.readFailureCount,
            coverFailureCount: status.coverFailureCount,
            unavailableFolders: status.unavailableFolders.length,
            ...(details.error && !details.cause
                ? {
                      errorCode: details.error.code,
                  }
                : {}),
        }
        if (outcome === 'failed') log.error('library.scan.finished', details.cause, logFields)
        else if (status.failedFiles || status.coverFailureCount) log.warn('library.scan.finished', logFields)
        else log.info('library.scan.finished', logFields)
        this.touch(status)
    }

    private touch(status: LibraryScanStatus): void {
        status.revision += 1
        this.dirty = true
    }

    private collectAlbumPreview(metadata: {
        albumTitle: string | null
        artist: string | null
        albumArtist: string | null
        coverPath: string | null
    }): void {
        if (!metadata.coverPath) return
        // Use the display path for both cached embedded artwork and folder images.
        if (this.seenCoverPaths.has(metadata.coverPath)) return
        this.seenCoverPaths.add(metadata.coverPath)
        const preview: LibraryAlbumPreview = {
            albumTitle: metadata.albumTitle,
            artist: metadata.albumArtist ?? metadata.artist,
            coverUrl: coverArtUrl(metadata.coverPath),
        }
        this.recentAlbums.push(preview)
        if (this.recentAlbums.length > SNAPSHOT_ALBUM_LIMIT) this.recentAlbums.shift()
        this.pendingNewAlbums.push(preview)
    }

    private startBroadcasting(): void {
        this.broadcastTimer ??= setInterval(() => this.broadcastIfDirty(), BROADCAST_INTERVAL_MS)
    }

    private finishBroadcasting(): void {
        this.broadcastIfDirty()
        if (this.broadcastTimer) {
            clearInterval(this.broadcastTimer)
            this.broadcastTimer = null
        }
    }

    private broadcastIfDirty(): void {
        if (!this.dirty || !this.status) return
        this.dirty = false
        const event = {
            status: { ...this.status },
            newAlbums: this.pendingNewAlbums.splice(0),
        }
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
                toRendererEmitter(win.webContents).send(ipcOperations.scanStatus, event)
            }
        }
    }
}
