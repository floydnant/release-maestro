/**
 * This module handles application-specific IPC communications
 * between the frontend and the electron backend.
 */

import { dialog, ipcMain, shell } from 'electron'
import { diContainer } from '../di'
// import { DatabaseClient } from '../database/database.client' // TODO: Use when needed
import {
    asAppIpcMain,
    emailImportTriggerSchema,
    FeedLoadError,
    Exception,
    reloadFeedItemsRequestSchema,
    loadLinkPreviewsRequestSchema,
    LibraryBrowseIpcChannel,
    LibraryIpcChannel,
    MetadataIpcChannel,
} from '@release-maestro/core'
import App from '../app'
import { openUrlInNativeBrowser } from '../external-url'
import { EmailImportService } from '../services/feed/email-import.service'
import { LibraryBrowseRepository } from '../services/library/library-browse.repository'
import { LibraryFoldersService } from '../services/library/library-folders.service'
import { LibraryScanService } from '../services/library/library-scan.service'
import { MetadataBackendService } from '../services/metadata/metadata.backend.service'
import { SettingsBackendService } from '../services/settings.backend.service'
import { WebScrapingService } from '../services/web-scraping/web-scraping.service'
import type { InjectionToken } from '../utils/dependency-injection.util'

const ipc = asAppIpcMain(ipcMain)

// Cancellation events have no reply channel and can arrive after a provider has stopped.
async function cancelExisting(token: InjectionToken<{ cancel(): void }>): Promise<void> {
    try {
        const service = await diContainer.getExisting(token)
        service?.cancel()
    } catch (error) {
        console.error(`Failed to cancel '${token.name}':`, error)
    }
}

const feedLoadFailure = (error: unknown): FeedLoadError => {
    console.error('Error loading feed:', error)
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

// Handle opening URLs in external browser
ipc.handle('open-url', async (_event, url) => {
    openUrlInNativeBrowser(url)
})

// Reveal a file/folder in the OS file manager (e.g. a failed import from settings)
ipc.handle('reveal-in-file-manager', async (_event, path) => {
    shell.showItemInFolder(path)
})

// Settings management (all reads/writes go through schema validation)
ipc.handle('get-settings', async () => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.getSettings()
})

ipc.handle('set-settings', async (_event, store) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.setSettings(store)
})

ipc.handle('patch-settings', async (_event, patch) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.patchSettings(patch)
})

// Email imports (lifecycle owned by EmailImportService; progress is streamed to all windows on
// `email-import-progress`)
ipc.handle('trigger-email-import', async (_event, request) => {
    const trigger = emailImportTriggerSchema.parse(request?.trigger)
    const importService = await diContainer.get(EmailImportService)
    await importService.start(trigger)
})

ipc.on('email-import-abort', () => cancelExisting(EmailImportService))

// Handle feed loading
ipc.handle('load-feed', async (_event, { index, count, excludedIds }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.loadFeed(index, count, excludedIds).catch(feedLoadFailure)
})

ipc.handle('reload-feed-items', async (_event, request) => {
    const { ids } = reloadFeedItemsRequestSchema.parse(request)
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return feedService.reloadFeedItems(ids).catch(feedLoadFailure)
})

// Link previews load independently so optional pages cannot delay release playback.
ipc.handle('load-link-previews', async (_event, request) => {
    const { urls } = loadLinkPreviewsRequestSchema.parse(request)
    const webScrapingService = await diContainer.get(WebScrapingService)
    return webScrapingService.getLinkMetaDataBatch(urls)
})

// Check if feed has items
ipc.handle('has-feed', async () => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.hasFeed().catch(err => {
        console.error('Error checking if feed exists:', err)
        return false
    })
})

// Mark feed item as viewed
ipc.handle('mark-feed-item-viewed', async (_event, { id, type, isSnoozed = false }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return await feedService.markFeedItemAsViewed(id, type, isSnoozed)
})

// ---------------------------------------------------------------------------
// Music-metadata engine (Rust JSONL worker) IPC
// ---------------------------------------------------------------------------

ipc.handle(MetadataIpcChannel.ping, async () => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.ping()
})

ipc.handle(MetadataIpcChannel.read, async (_event, request) => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.readFile(request.path)
})

ipc.handle(MetadataIpcChannel.write, async (_event, request) => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.writeTags(request.path, request.update)
})

// ---------------------------------------------------------------------------
// Library scans (lifecycle owned by LibraryScanService; status is streamed to
// all windows on `library:scan-status`)
// ---------------------------------------------------------------------------

ipc.handle(LibraryIpcChannel.pickFolders, async () => {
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

ipc.handle(LibraryIpcChannel.validateFolders, async (_event, request) => {
    const foldersService = await diContainer.get(LibraryFoldersService)
    return foldersService.validate(request.paths)
})

ipc.handle(LibraryIpcChannel.startScan, async (_event, request) => {
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.startScan(request.trigger, request.paths)
})

ipc.on(LibraryIpcChannel.cancelScan, () => cancelExisting(LibraryScanService))

ipc.handle(LibraryIpcChannel.getScanStatus, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.getSnapshot()
})

// ---------------------------------------------------------------------------
// Library browsing (windowed reads, see ADR 0004). One-shot request/response —
// the renderer's own pipeline decides which window is still wanted, and a
// superseded window is simply dropped there.
// ---------------------------------------------------------------------------

ipc.handle(LibraryBrowseIpcChannel.querySongs, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.querySongs(request)
})

ipc.handle(LibraryBrowseIpcChannel.describeSongFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeSongFilter(request.filter)
})

ipc.handle(LibraryBrowseIpcChannel.queryAlbums, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.queryAlbums(request)
})

ipc.handle(LibraryBrowseIpcChannel.describeAlbumFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeAlbumFilter(request.filter)
})

ipc.handle(LibraryBrowseIpcChannel.getAlbumDetail, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.getAlbumDetail(request.albumId)
})

ipc.handle(LibraryBrowseIpcChannel.queryArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtists(request)
})
ipc.handle(LibraryBrowseIpcChannel.getArtistDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getArtistDetail(request.artistId)
})
ipc.handle(LibraryBrowseIpcChannel.queryArtistRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtistRecordLabels(request.artistId, request.window)
})

ipc.handle(LibraryBrowseIpcChannel.queryGenres, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenres(request)
})
ipc.handle(LibraryBrowseIpcChannel.getGenreDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getGenreDetail(request.genreId)
})
ipc.handle(LibraryBrowseIpcChannel.queryGenreRelated, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenreRelated(request)
})

ipc.handle(LibraryBrowseIpcChannel.queryRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabels(request)
})
ipc.handle(LibraryBrowseIpcChannel.getRecordLabelDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getRecordLabelDetail(request.recordLabelId)
})
ipc.handle(LibraryBrowseIpcChannel.queryRecordLabelArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabelArtists(request)
})
