/**
 * This module handles application-specific IPC communications
 * between the frontend and the electron backend.
 */

import { app, dialog, ipcMain, shell } from 'electron'
import { diContainer } from '../di'
// import { DatabaseClient } from '../database/database.client' // TODO: Use when needed
import {
    emailImportTriggerSchema,
    FeedLoadError,
    LibraryBrowseIpcChannel,
    LibraryIpcChannel,
    MetadataIpcChannel,
} from '@release-maestro/core'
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

// Handle opening URLs in external browser
handle('open-url', async (_event, url) => {
    openUrlInNativeBrowser(url)
})

// Reveal a file/folder in the OS file manager (e.g. a failed import from settings)
handle('reveal-in-file-manager', async (_event, path) => {
    shell.showItemInFolder(path)
})

// Settings management (all reads/writes go through schema validation)
handle('get-settings', async () => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.getSettings()
})

handle('set-settings', async (_event, store) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.setSettings(store)
})

handle('patch-settings', async (_event, patch) => {
    const settingsService = await diContainer.get(SettingsBackendService)
    return settingsService.patchSettings(patch)
})

// Email imports (lifecycle owned by EmailImportService; progress is streamed to all windows on
// `email-import-progress`)
handle('trigger-email-import', async (_event, request) => {
    const trigger = emailImportTriggerSchema.parse(request?.trigger)
    const { EmailImportService } = await import('../services/feed/email-import.service')
    const importService = await diContainer.get(EmailImportService)
    await importService.start(trigger)
})

on('email-import-abort', async () => {
    const { EmailImportService } = await import('../services/feed/email-import.service')
    const importService = await diContainer.get(EmailImportService)
    importService.cancel()
})

// Handle feed loading
handle('load-feed', async (_event, { index, count, excludedIds }) => {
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
handle('has-feed', async () => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)

    return await feedService.hasFeed().catch(err => {
        console.error('Error checking if feed exists:', err)
        return false
    })
})

// Mark feed item as viewed
handle('mark-feed-item-viewed', async (_event, { id, type, isSnoozed = false }) => {
    const { FeedBackendService } = await import('../services/feed/feed.backend.service')
    const feedService = await diContainer.get(FeedBackendService)
    return await feedService.markFeedItemAsViewed(id, type, isSnoozed)
})

// ---------------------------------------------------------------------------
// Music-metadata engine (Rust JSONL worker) IPC
// ---------------------------------------------------------------------------

handle(MetadataIpcChannel.ping, async () => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.ping()
})

handle(MetadataIpcChannel.read, async (_event, request) => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.readFile(request.path)
})

handle(MetadataIpcChannel.write, async (_event, request) => {
    const metadataService = await diContainer.get(MetadataBackendService)
    return metadataService.writeTags(request.path, request.update)
})

// ---------------------------------------------------------------------------
// Library scans (lifecycle owned by LibraryScanService; status is streamed to
// all windows on `library:scan-status`)
// ---------------------------------------------------------------------------

handle(LibraryIpcChannel.pickFolders, async () => {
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

handle(LibraryIpcChannel.validateFolders, async (_event, request) => {
    const foldersService = await diContainer.get(LibraryFoldersService)
    return foldersService.validate(request.paths)
})

handle(LibraryIpcChannel.startScan, async (_event, request) => {
    if (app.isPackaged && (request.trigger === 'debug' || request.paths !== undefined)) {
        throw new Error('Custom scan paths are available only in development')
    }
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.startScan(request.trigger, request.paths)
})

on(LibraryIpcChannel.cancelScan, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    scanService.cancel()
})

handle(LibraryIpcChannel.getScanStatus, async () => {
    const scanService = await diContainer.get(LibraryScanService)
    return scanService.getSnapshot()
})

// ---------------------------------------------------------------------------
// Library browsing (windowed reads, see ADR 0004). One-shot request/response —
// the renderer's own pipeline decides which window is still wanted, and a
// superseded window is simply dropped there.
// ---------------------------------------------------------------------------

handle(LibraryBrowseIpcChannel.querySongs, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.querySongs(request)
})

handle(LibraryBrowseIpcChannel.describeSongFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeSongFilter(request.filter)
})

handle(LibraryBrowseIpcChannel.queryAlbums, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.queryAlbums(request)
})

handle(LibraryBrowseIpcChannel.describeAlbumFilter, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.describeAlbumFilter(request.filter)
})

handle(LibraryBrowseIpcChannel.getAlbumDetail, async (_event, request) => {
    const browseRepository = await diContainer.get(LibraryBrowseRepository)
    return browseRepository.getAlbumDetail(request.albumId)
})

handle(LibraryBrowseIpcChannel.queryArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtists(request)
})
handle(LibraryBrowseIpcChannel.getArtistDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getArtistDetail(request.artistId)
})
handle(LibraryBrowseIpcChannel.queryArtistRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryArtistRecordLabels(request.artistId, request.window)
})

handle(LibraryBrowseIpcChannel.queryGenres, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenres(request)
})
handle(LibraryBrowseIpcChannel.getGenreDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getGenreDetail(request.genreId)
})
handle(LibraryBrowseIpcChannel.queryGenreRelated, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryGenreRelated(request)
})

handle(LibraryBrowseIpcChannel.queryRecordLabels, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabels(request)
})
handle(LibraryBrowseIpcChannel.getRecordLabelDetail, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.getRecordLabelDetail(request.recordLabelId)
})
handle(LibraryBrowseIpcChannel.queryRecordLabelArtists, async (_event, request) => {
    const repository = await diContainer.get(LibraryBrowseRepository)
    return repository.queryRecordLabelArtists(request)
})
