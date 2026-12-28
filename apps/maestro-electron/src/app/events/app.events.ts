import { mkdir } from 'node:fs/promises'
/**
 * This module handles application-specific IPC communications
 * between the frontend and the electron backend.
 */

import { isAbsolute } from 'node:path'
import { clipboard, dialog, ipcMain, shell } from 'electron'
import { diContainer, bandcamp } from '../di'
// import { DatabaseClient } from '../database/database.client' // TODO: Use when needed
import { Exception, diagnosticEntry, ipcOperations, type FeedLoadError } from '@release-maestro/core'
import App from '../app'
import { diagnosticsWindow, openDiagnostics } from '../diagnostics-window'
import { viewerRequests, type ActiveOperation, diagnosticFields } from '@release-maestro/core'
import { readLogPage, sessionId } from '../logging/logger'
import { openUrlInNativeBrowser } from '../external-url'
import { EmailImportService } from '../services/feed/email-import.service'
import { LibraryBrowseRepository } from '../services/library/library-browse.repository'
import { LibraryFoldersService } from '../services/library/library-folders.service'
import { LibraryScanService } from '../services/library/library-scan.service'
import { MetadataBackendService } from '../services/metadata/metadata.backend.service'
import { SettingsBackendService } from '../services/settings.backend.service'
import { WebScrapingService } from '../services/web-scraping/web-scraping.service'
import type { InjectionToken } from '../utils/dependency-injection.util'
import { createMainLogger, writeDiagnosticEntry } from '../logging/logger'

import './report.events'
import { handle, on } from './desktop-ipc'
const log = createMainLogger('ipc')

// Cancellation events have no reply channel and can arrive after a provider has stopped.
async function cancelExisting(token: InjectionToken<{ cancel(): void }>): Promise<void> {
    try {
        const service = await diContainer.getExisting(token)
        service?.cancel()
    } catch (error) {
        log.error('ipc.cancel.failed', error, { provider: token.name })
    }
}

const feedLoadFailure = (error: unknown): FeedLoadError => {
    log.error('feed.load.failed', error)
    if (!(error instanceof Error)) throw error
    return {
        isError: true,
        message: error.message,
        name: error.name,
        userFacingMessage:
            error instanceof Exception
                ? error.userFacingMessage
                : 'Failed to load feed. Please try again later.',
    }
}

export default class AppEvents {
    static bootstrapAppEvents(): Electron.IpcMain {
        return ipcMain
    }
}

function requireAbsolutePaths(paths: readonly string[]): void {
    if (!paths.every(isAbsolute)) throw new Error('Expected absolute paths')
}

handle(ipcOperations.openUrl, async (_event, url) => {
    openUrlInNativeBrowser(url)
})

// Reveal a file/folder in the OS file manager (e.g. a failed import from settings)
handle(ipcOperations.revealInFileManager, async (_event, path) => {
    requireAbsolutePaths([path])
    shell.showItemInFolder(path)
})

// Settings management (all reads/writes go through schema validation)
handle(ipcOperations.getSettings, async () => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.getSettings()
})

handle(ipcOperations.setSettings, async (_event, store) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.setSettings(store)
})

handle(ipcOperations.patchSettings, async (_event, patch) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.patchSettings(patch)
})

// Email imports (lifecycle owned by EmailImportService; progress is streamed to the main window on
// `email-import-progress`)
handle(ipcOperations.triggerEmailImport, async (_event, request) => {
    const importService = await diContainer.get(EmailImportService)
    if (request.trigger === 'auto') importService.replay()
    await importService.start(request.trigger)
})

on(ipcOperations.cancelEmailImport, () => cancelExisting(EmailImportService))

// Handle feed loading
handle(ipcOperations.loadFeed, async (_event, { index, count, excludedIds }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.loadFeed(index, count, excludedIds).catch(feedLoadFailure)
})

handle(ipcOperations.reloadFeedItems, async (_event, { ids }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return feedService.reloadFeedItems(ids).catch(feedLoadFailure)
})

// Link previews load independently so optional pages cannot delay release playback.
handle(ipcOperations.loadLinkPreviews, async (_event, { urls }) => {
    const webScrapingService = await diContainer.get(WebScrapingService)
    return webScrapingService.getLinkMetaDataBatch(urls)
})

handle(ipcOperations.logDiagnostic, (_event, entry) => {
    writeDiagnosticEntry(
        diagnosticEntry(
            entry.level,
            entry.scope,
            entry.event,
            { ...entry.fields, window: 'main' },
            undefined,
            entry.time,
        ),
        'renderer',
    )
})
handle(ipcOperations.openDiagnostics, () => openDiagnostics())
let focusImport: string | undefined
handle(ipcOperations.inspectImport, async (_event, id) => {
    focusImport = id
    try {
        await openDiagnostics()
    } catch {
        focusImport = undefined
        throw new Error('Diagnostics unavailable')
    }
})
let readingTraffic = false
handle(viewerRequests.traffic, async (_event, revision) => {
    if (readingTraffic) throw new Error('Bandcamp history busy')
    readingTraffic = true
    try {
        return await bandcamp.diagnostics(revision)
    } catch {
        throw new Error('Bandcamp history unavailable')
    } finally {
        readingTraffic = false
    }
})
handle(viewerRequests.copyEvent, async (_event, entry) => {
    await clipboard.writeText(JSON.stringify({ ...entry, fields: diagnosticFields(entry.fields) }, null, 2))
})
handle(viewerRequests.pin, (_event, pin) => diagnosticsWindow()?.setAlwaysOnTop(pin))
handle(viewerRequests.logDiagnostic, (_event, entry) => {
    writeDiagnosticEntry(
        diagnosticEntry(
            entry.level,
            entry.scope,
            entry.event,
            { ...entry.fields, window: 'diagnostics' },
            undefined,
            entry.time,
        ),
        'renderer',
    )
})
let reading: Electron.WebFrameMain | null = null
handle(viewerRequests.read, async (event, cursor) => {
    if (reading === event.senderFrame) throw new Error('Already reading diagnostics')
    const frame = event.senderFrame
    reading = frame
    try {
        const [page, scan, mail] = await Promise.all([
            Promise.resolve()
                .then(() => readLogPage(cursor))
                .catch(() => ({
                    cursor,
                    logsUnavailable: true,
                    records: [],
                    more: false,
                    gap: false,
                    dropped: 0,
                })),
            diContainer.getReady(LibraryScanService),
            diContainer.getReady(EmailImportService),
        ])
        const active: ActiveOperation[] = []
        if (scan?.activity) active.push(scan.activity)
        if (mail?.activity) active.push(mail.activity)
        const target = focusImport
        if (!frame?.isDestroyed()) focusImport = undefined
        return {
            ...page,
            focusImport: target,
            sessionId,
            active,
            pinned: diagnosticsWindow()?.isAlwaysOnTop() ?? false,
        }
    } catch {
        throw new Error('Diagnostics unavailable')
    } finally {
        if (reading === frame) reading = null
    }
})
handle(ipcOperations.openLogFolder, async () => {
    const { appPaths } = await import('../app-env')
    await mkdir(appPaths.log, { recursive: true, mode: 0o700 })
    if (await shell.openPath(appPaths.log)) throw new Error('Could not open the diagnostics folder')
})

// Check if feed has items
handle(ipcOperations.hasFeed, async () => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.hasFeed().catch(err => {
        log.error('feed.exists-check.failed', err)
        return false
    })
})

// Mark feed item as viewed
handle(ipcOperations.markFeedItemViewed, async (_event, view) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return await feedService.markFeedItemAsViewed(view)
})

// ---------------------------------------------------------------------------
// Music-metadata engine (Rust JSONL worker) IPC
// ---------------------------------------------------------------------------

handle(ipcOperations.pingMetadata, async () => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.ping()
})

handle(ipcOperations.readMetadata, async (_event, request) => {
    requireAbsolutePaths([request.path])
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.readFile(request.path)
})

handle(ipcOperations.writeMetadata, async (_event, request) => {
    requireAbsolutePaths([request.path])
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.writeTags(request.path, request.update)
})

// ---------------------------------------------------------------------------
// Library scans (lifecycle owned by LibraryScanService; status is streamed to
// the main window on `library:scan-status`)
// ---------------------------------------------------------------------------

handle(ipcOperations.pickFolders, async () => {
    const options: Electron.OpenDialogOptions = {
        properties: ['openDirectory', 'multiSelections', 'createDirectory'],
    }
    const result = App.mainWindow
        ? await dialog.showOpenDialog(App.mainWindow, options)
        : await dialog.showOpenDialog(options)
    if (result.canceled) return null

    const foldersService = await diContainer.get(LibraryFoldersService)
    return foldersService.canonicalizeSelection(result.filePaths)
})

handle(ipcOperations.validateFolders, async (_event, request) => {
    const foldersService = await diContainer.get(LibraryFoldersService)
    return foldersService.validate(request.paths)
})

handle(ipcOperations.startScan, async (_event, request) => {
    if (!App.debugIpcEnabled && (request.trigger === 'debug' || request.paths !== undefined)) {
        throw new Error('Custom scan paths are available only in development')
    }
    if (request.paths) requireAbsolutePaths(request.paths)
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.startScan(request.trigger, request.paths)
})

on(ipcOperations.cancelScan, () => cancelExisting(LibraryScanService))

handle(ipcOperations.getScanStatus, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.getSnapshot()
})

// ---------------------------------------------------------------------------
// Library browsing (windowed reads, see ADR 0004). One-shot request/response —
// the renderer's own pipeline decides which window is still wanted, and a
// superseded window is simply dropped there.
// ---------------------------------------------------------------------------

handle(ipcOperations.querySongs, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.querySongs(request)
})

handle(ipcOperations.describeSongFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeSongFilter(request.filter)
})

handle(ipcOperations.queryAlbums, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.queryAlbums(request)
})

handle(ipcOperations.describeAlbumFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeAlbumFilter(request.filter)
})

handle(ipcOperations.getAlbumDetail, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.getAlbumDetail(request.albumId)
})

handle(ipcOperations.queryArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtists(request)
})
handle(ipcOperations.getArtistDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getArtistDetail(request.artistId)
})
handle(ipcOperations.queryArtistRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtistRecordLabels(request.artistId, request.window)
})

handle(ipcOperations.queryGenres, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenres(request)
})
handle(ipcOperations.getGenreDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getGenreDetail(request.genreId)
})
handle(ipcOperations.queryGenreRelated, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenreRelated(request)
})

handle(ipcOperations.queryRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabels(request)
})
handle(ipcOperations.getRecordLabelDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getRecordLabelDetail(request.recordLabelId)
})
handle(ipcOperations.queryRecordLabelArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabelArtists(request)
})
