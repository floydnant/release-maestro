/**
 * This module handles application-specific IPC communications
 * between the frontend and the electron backend.
 */

import { isAbsolute } from 'node:path'
import { app, dialog, ipcMain, shell } from 'electron'
import { diContainer } from '../di'
// import { DatabaseClient } from '../database/database.client' // TODO: Use when needed
import { mainOperations, type FeedLoadError } from '@release-maestro/core'
import App from '../app'
import { openUrlInNativeBrowser } from '../external-url'
import { LibraryBrowseRepository } from '../services/library/library-browse.repository'
import { LibraryFoldersService } from '../services/library/library-folders.service'
import { LibraryScanService } from '../services/library/library-scan.service'
import { MetadataBackendService } from '../services/metadata/metadata.backend.service'
import { SettingsBackendService } from '../services/settings.backend.service'

import { handle, on } from './desktop-ipc'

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
    const { EmailImportService } = await import('../services/feed/email-import.service')
    const importService = await diContainer.get(EmailImportService)
    await importService.start(request.trigger)
})

on(mainOperations.cancelEmailImport, async () => {
    const { EmailImportService } = await import('../services/feed/email-import.service')
    const importService = await diContainer.get(EmailImportService)
    importService.cancel()
})

// Handle feed loading
handle(mainOperations.loadFeed, async (_event, { index, count, excludedIds }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.loadFeed(index, count, excludedIds).catch(err => {
        console.error('Error loading feed:', err)

        if (err instanceof Error) {
            return {
                isError: true,
                message: err.message,
                name: err.name,
                userFacingMessage:
                    (err as FeedLoadError).userFacingMessage ??
                    'Failed to load feed. Please try again later.',
            } satisfies FeedLoadError
        }

        throw err
    })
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
handle(mainOperations.markFeedItemViewed, async (_event, { id, type, isSnoozed = false }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return await feedService.markFeedItemAsViewed(id, type, isSnoozed)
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

on(mainOperations.cancelScan, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    scanService.cancel()
})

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
