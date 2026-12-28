import type { ImportDelay } from '../logging/traffic'
import { rendererDiagnosticSchema } from '../logging/diagnostic-log'
import type { WebContents } from 'electron'
import { z } from 'zod'
import { appSettingsPatchSchema, appSettingsSchema, type AppSettings } from '../schemas/app-settings.schema'
import { emailImportTriggerSchema, type EmailImportProgressUpdate } from '../schemas/email.schema'
import {
    feedItemViewSchema,
    MAX_FEED_PAGE_SIZE,
    reloadFeedItemsRequestSchema,
    type HydratedFeedItem,
} from '../schemas/feed.schema'
import {
    albumFilterSchema,
    albumQuerySchema,
    browseWindowSchema,
    genreRelatedQuerySchema,
    nameSortedQuerySchema,
    songFilterSchema,
    songQuerySchema,
    type AlbumDetailResult,
    type AlbumFilterDescription,
    type AlbumWindowResult,
    type ArtistDetailResult,
    type ArtistRecordLabelWindowResult,
    type ArtistWindowResult,
    type GenreDetailResult,
    type GenreRelatedWindowResult,
    type GenreWindowResult,
    type RecordLabelArtistsWindowResult,
    type RecordLabelDetailResult,
    type RecordLabelWindowResult,
    type SongFilterDescription,
    type SongWindowResult,
} from '../schemas/library-browse.schema'
import {
    requestedLibraryScanTriggers,
    type LibraryFolderValidation,
    type LibraryScanSnapshot,
    type LibraryScanStatus,
    type LibraryScanStatusEvent,
} from '../schemas/library.schema'
import { loadLinkPreviewsRequestSchema, type ScrapedLinkMetadata } from '../schemas/web-scraping.schema'
import { songMetadataUpdateSchema, type PingResult, type SongMetadata } from '../schemas/metadata.schema'
import {
    defineIpcCommand,
    defineIpcEvent,
    defineIpcRequest,
    type IpcOperation,
    type IpcOperations,
    type PayloadOf,
} from './ipc-contract'

/** Error envelope returned by `load-feed` when feed loading fails (see app.events). */
export interface FeedLoadError {
    isError: true
    message: string
    name: string
    userFacingMessage?: string
}

const text = z.string()
const paths = z.array(text) // Main applies platform path rules where the operation uses the paths.
const offset = z.number().int().nonnegative()
const nameWindow = z.object({ query: nameSortedQuerySchema, window: browseWindowSchema })
const artistId = z.object({ artistId: text })
const recordLabelId = z.object({ recordLabelId: text })

/** Requests and commands go to main. Events go to renderer subscribers. */
export const ipcOperations = {
    // Window and application lifecycle
    minimizeWindow: defineIpcRequest()({ channel: 'window-minimize' }),
    toggleMaximizeWindow: defineIpcRequest<boolean>()({ channel: 'window-toggle-maximize' }),
    closeWindow: defineIpcRequest()({ channel: 'window-close' }),
    logDiagnostic: defineIpcRequest()({ channel: 'diagnostics:log', input: rendererDiagnosticSchema }),
    inspectImport: defineIpcRequest()({ channel: 'diagnostics:import', input: z.uuid() }),
    openDiagnostics: defineIpcRequest()({ channel: 'diagnostics:open' }),
    openLogFolder: defineIpcRequest()({ channel: 'diagnostics:open-folder' }),
    getAppVersion: defineIpcRequest<string>()({ channel: 'get-app-version' }),
    openUrl: defineIpcRequest()({
        channel: 'open-url',
        input: text,
    }),
    // Selects a file or folder in the OS file manager.
    revealInFileManager: defineIpcRequest()({
        channel: 'reveal-in-file-manager',
        input: text,
    }),

    // Settings
    getSettings: defineIpcRequest<AppSettings>()({ channel: 'get-settings' }),
    setSettings: defineIpcRequest<AppSettings>()({
        channel: 'set-settings',
        input: appSettingsSchema,
    }),
    patchSettings: defineIpcRequest<AppSettings>()({
        channel: 'patch-settings',
        input: appSettingsPatchSchema,
    }),

    // Feed and email import
    // Starts an import or joins the active import until it settles.
    triggerEmailImport: defineIpcRequest()({
        channel: 'trigger-email-import',
        input: z.object({ trigger: emailImportTriggerSchema }),
    }),
    cancelEmailImport: defineIpcCommand({ channel: 'email-import-abort' }),
    loadFeed: defineIpcRequest<HydratedFeedItem[] | FeedLoadError>()({
        channel: 'load-feed',
        input: z.object({
            index: offset,
            count: offset.max(MAX_FEED_PAGE_SIZE),
            excludedIds: z.array(text).optional(),
        }),
    }),
    reloadFeedItems: defineIpcRequest<HydratedFeedItem[] | FeedLoadError>()({
        channel: 'reload-feed-items',
        input: reloadFeedItemsRequestSchema,
    }),
    loadLinkPreviews: defineIpcRequest<Record<string, ScrapedLinkMetadata>>()({
        channel: 'load-link-previews',
        input: loadLinkPreviewsRequestSchema,
    }),
    hasFeed: defineIpcRequest<boolean>()({ channel: 'has-feed' }),
    markFeedItemViewed: defineIpcRequest()({
        channel: 'mark-feed-item-viewed',
        input: feedItemViewSchema,
    }),

    // Library scans
    pickFolders: defineIpcRequest<string[] | null>()({ channel: 'library:pick-folders' }),
    validateFolders: defineIpcRequest<LibraryFolderValidation[]>()({
        channel: 'library:validate-folders',
        input: z.object({ paths }),
    }),
    startScan: defineIpcRequest<LibraryScanStatus>()({
        channel: 'library:start-scan',
        input: z.object({
            trigger: z.enum(requestedLibraryScanTriggers),
            // Debug tooling can override the configured library folders.
            paths: paths.optional(),
        }),
    }),
    cancelScan: defineIpcCommand({ channel: 'library:cancel-scan' }),
    getScanStatus: defineIpcRequest<LibraryScanSnapshot>()({ channel: 'library:get-scan-status' }),

    // Windowed library browsing (ADR 0004)
    queryArtists: defineIpcRequest<ArtistWindowResult>()({
        channel: 'library:query-artists',
        input: nameWindow,
    }),
    getArtistDetail: defineIpcRequest<ArtistDetailResult>()({
        channel: 'library:get-artist-detail',
        input: artistId,
    }),
    queryArtistRecordLabels: defineIpcRequest<ArtistRecordLabelWindowResult>()({
        channel: 'library:query-artist-record-labels',
        input: artistId.extend({ window: browseWindowSchema }),
    }),
    queryGenres: defineIpcRequest<GenreWindowResult>()({
        channel: 'library:query-genres',
        input: nameWindow,
    }),
    getGenreDetail: defineIpcRequest<GenreDetailResult>()({
        channel: 'library:get-genre-detail',
        input: z.object({ genreId: text }),
    }),
    queryGenreRelated: defineIpcRequest<GenreRelatedWindowResult>()({
        channel: 'library:query-genre-related',
        input: z.object({
            query: genreRelatedQuerySchema,
            window: browseWindowSchema,
        }),
    }),
    queryRecordLabels: defineIpcRequest<RecordLabelWindowResult>()({
        channel: 'library:query-record-labels',
        input: nameWindow,
    }),
    getRecordLabelDetail: defineIpcRequest<RecordLabelDetailResult>()({
        channel: 'library:get-record-label-detail',
        input: recordLabelId,
    }),
    queryRecordLabelArtists: defineIpcRequest<RecordLabelArtistsWindowResult>()({
        channel: 'library:query-record-label-artists',
        input: recordLabelId.extend({ window: browseWindowSchema }),
    }),
    querySongs: defineIpcRequest<SongWindowResult>()({
        channel: 'library:query-songs',
        input: z.object({
            query: songQuerySchema,
            window: browseWindowSchema,
        }),
    }),
    // Filter labels change less often than the viewport and travel separately from rows.
    describeSongFilter: defineIpcRequest<SongFilterDescription>()({
        channel: 'library:describe-song-filter',
        input: z.object({ filter: songFilterSchema }),
    }),
    queryAlbums: defineIpcRequest<AlbumWindowResult>()({
        channel: 'library:query-albums',
        input: z.object({
            query: albumQuerySchema,
            window: browseWindowSchema,
        }),
    }),
    describeAlbumFilter: defineIpcRequest<AlbumFilterDescription>()({
        channel: 'library:describe-album-filter',
        input: z.object({ filter: albumFilterSchema }),
    }),
    getAlbumDetail: defineIpcRequest<AlbumDetailResult>()({
        channel: 'library:get-album-detail',
        input: z.object({ albumId: text }),
    }),

    // Metadata debug console
    pingMetadata: defineIpcRequest<PingResult>()({
        channel: 'metadata:ping',
        developmentOnly: true,
    }),
    readMetadata: defineIpcRequest<SongMetadata | null>()({
        channel: 'metadata:read',
        input: z.object({ path: text }),
        developmentOnly: true,
    }),
    writeMetadata: defineIpcRequest<SongMetadata>()({
        channel: 'metadata:write',
        input: z.object({
            path: text,
            update: songMetadataUpdateSchema,
        }),
        developmentOnly: true,
    }),

    // Notifications published by main
    emailImportDelay: defineIpcEvent<ImportDelay | null>()({ channel: 'email-import-delay' }),
    emailImportProgress: defineIpcEvent<EmailImportProgressUpdate>()({ channel: 'email-import-progress' }),
    scanStatus: defineIpcEvent<LibraryScanStatusEvent>()({ channel: 'library:scan-status' }),
} satisfies IpcOperations

export type StartLibraryScanRequest = PayloadOf<typeof ipcOperations.startScan>
export type QueryArtistsRequest = PayloadOf<typeof ipcOperations.queryArtists>
export type QueryGenresRequest = PayloadOf<typeof ipcOperations.queryGenres>
export type QueryGenreRelatedRequest = PayloadOf<typeof ipcOperations.queryGenreRelated>
export type QueryRecordLabelsRequest = PayloadOf<typeof ipcOperations.queryRecordLabels>
export type QueryRecordLabelArtistsRequest = PayloadOf<typeof ipcOperations.queryRecordLabelArtists>
export type QuerySongsRequest = PayloadOf<typeof ipcOperations.querySongs>
export type QueryAlbumsRequest = PayloadOf<typeof ipcOperations.queryAlbums>

export type IpcOperationOfKind<Kind extends IpcOperation['kind']> = Extract<
    (typeof ipcOperations)[keyof typeof ipcOperations],
    { kind: Kind }
>

/** Sends a renderer event using its declared payload type. */
export function toRendererEmitter(webContents: WebContents) {
    return {
        send<T extends IpcOperationOfKind<'event'>>(operation: T, payload: PayloadOf<T>) {
            webContents.send(operation.channel, payload)
        },
    }
}
