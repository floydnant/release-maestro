/**
 * This module handles application-specific IPC communications
 * between the frontend and the electron backend.
 */

import { isAbsolute } from 'node:path'
import { app, dialog, ipcMain, shell } from 'electron'
import { diContainer } from '../di'
// import { DatabaseClient } from '../database/database.client' // TODO: Use when needed
import { Exception, mainOperations, type FeedLoadError } from '@release-maestro/core'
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

import { handle, on } from './desktop-ipc'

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

function requireAbsolutePaths(paths: readonly string[]): void {
    if (!paths.every(isAbsolute)) throw new Error('Expected absolute paths')
}

handle(mainOperations.openUrl, async (_event, url) => {
    openUrlInNativeBrowser(url)
})

// Reveal a file/folder in the OS file manager (e.g. a failed import from settings)
handle(mainOperations.revealInFileManager, async (_event, path) => {
    requireAbsolutePaths([path])
    shell.showItemInFolder(path)
})

// Settings management (all reads/writes go through schema validation)
handle(mainOperations.getSettings, async () => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.getSettings()
})

handle(mainOperations.setSettings, async (_event, store) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.setSettings(store)
})

handle(mainOperations.patchSettings, async (_event, patch) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.patchSettings(patch)
})

// Email imports (lifecycle owned by EmailImportService; progress is streamed to all windows on
// `email-import-progress`)
handle(mainOperations.triggerEmailImport, async (_event, request) => {
    const importService = await diContainer.get(EmailImportService)
    await importService.start(request.trigger)
})

on(mainOperations.cancelEmailImport, () => cancelExisting(EmailImportService))

// Handle feed loading
handle(mainOperations.loadFeed, async (_event, { index, count, excludedIds }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.loadFeed(index, count, excludedIds).catch(feedLoadFailure)
})

handle(mainOperations.reloadFeedItems, async (_event, { ids }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return feedService.reloadFeedItems(ids).catch(feedLoadFailure)
})

// Link previews load independently so optional pages cannot delay release playback.
handle(mainOperations.loadLinkPreviews, async (_event, { urls }) => {
    const webScrapingService = await diContainer.get(WebScrapingService)
    return webScrapingService.getLinkMetaDataBatch(urls)
})

// Check if feed has items
handle(mainOperations.hasFeed, async () => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.hasFeed().catch(err => {
        console.error('Error checking if feed exists:', err)
        return false
    })
})

// Mark feed item as viewed
handle(mainOperations.markFeedItemViewed, async (_event, view) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return await feedService.markFeedItemAsViewed(view)
})

// ---------------------------------------------------------------------------
// Music-metadata engine (Rust JSONL worker) IPC
// ---------------------------------------------------------------------------

handle(mainOperations.pingMetadata, async () => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.ping()
})

handle(mainOperations.readMetadata, async (_event, request) => {
    requireAbsolutePaths([request.path])
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.readFile(request.path)
})

handle(mainOperations.writeMetadata, async (_event, request) => {
    requireAbsolutePaths([request.path])
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.writeTags(request.path, request.update)
})

// ---------------------------------------------------------------------------
// Library scans (lifecycle owned by LibraryScanService; status is streamed to
// all windows on `library:scan-status`)
// ---------------------------------------------------------------------------

handle(mainOperations.pickFolders, async () => {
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

handle(mainOperations.validateFolders, async (_event, request) => {
    const foldersService = await diContainer.get(LibraryFoldersService)
    return foldersService.validate(request.paths)
})

handle(mainOperations.startScan, async (_event, request) => {
    if (app.isPackaged && (request.trigger === 'debug' || request.paths !== undefined)) {
        throw new Error('Custom scan paths are available only in development')
    }
    if (request.paths) requireAbsolutePaths(request.paths)
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.startScan(request.trigger, request.paths)
})

on(mainOperations.cancelScan, () => cancelExisting(LibraryScanService))

handle(mainOperations.getScanStatus, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.getSnapshot()
})

// ---------------------------------------------------------------------------
// Library browsing (windowed reads, see ADR 0004). One-shot request/response —
// the renderer's own pipeline decides which window is still wanted, and a
// superseded window is simply dropped there.
// ---------------------------------------------------------------------------

handle(mainOperations.querySongs, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.querySongs(request)
})

handle(mainOperations.describeSongFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeSongFilter(request.filter)
})

handle(mainOperations.queryAlbums, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.queryAlbums(request)
})

handle(mainOperations.describeAlbumFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeAlbumFilter(request.filter)
})

handle(mainOperations.getAlbumDetail, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.getAlbumDetail(request.albumId)
})

handle(mainOperations.queryArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtists(request)
})
handle(mainOperations.getArtistDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getArtistDetail(request.artistId)
})
handle(mainOperations.queryArtistRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtistRecordLabels(request.artistId, request.window)
})

handle(mainOperations.queryGenres, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenres(request)
})
handle(mainOperations.getGenreDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getGenreDetail(request.genreId)
})
handle(mainOperations.queryGenreRelated, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenreRelated(request)
})

handle(mainOperations.queryRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabels(request)
})
handle(mainOperations.getRecordLabelDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getRecordLabelDetail(request.recordLabelId)
})
handle(mainOperations.queryRecordLabelArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabelArtists(request)
})
