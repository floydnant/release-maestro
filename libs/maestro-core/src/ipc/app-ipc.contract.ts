import type { WebContents } from 'electron'
import { z } from 'zod'
import { appSettingsSchema, type AppSettings } from '../schemas/app-settings.schema'
import { emailImportTriggerSchema, type EmailImportProgressUpdate } from '../schemas/email.schema'
import { bandcampTralbumFeedItem, type HydratedFeedItem } from '../schemas/feed.schema'
import {
    AlbumSortField,
    SongPresence,
    SongSortField,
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
import type { PingResult, SongMetadata, SongMetadataUpdate } from '../schemas/metadata.schema'
import {
    defineIpcEvent,
    defineIpcRequest,
    type ByChannel,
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
// The repository clamps browse windows, including negative values from overscroll.
const browseWindow = z.object({ offset: z.number(), limit: z.number() })
const direction = z.enum(['asc', 'desc'])
const nameQuery = z.object({ search: text, sort: z.object({ field: z.literal('name'), direction }) })
const nameWindow = z.object({ query: nameQuery, window: browseWindow })
const artistId = z.object({ artistId: text })
const recordLabelId = z.object({ recordLabelId: text })
const albumFilter = z.object({
    albumArtistIds: z.array(text).optional(),
    recordLabelIds: z.array(text).optional(),
    genreIds: z.array(text).optional(),
})
const songFilter = albumFilter.omit({ albumArtistIds: true }).extend({
    artistIds: z.array(text).optional(),
    albumIds: z.array(text).optional(),
    presence: z.enum(SongPresence).optional(),
})

const settingsPatch = appSettingsSchema.partial()
const metadataUpdate = z.object({}).passthrough()

/** Named operations the main process accepts from preload. */
export const mainOperations = {
    // Window and application lifecycle
    minimizeWindow: defineIpcRequest()({ channel: 'window-minimize' }),
    toggleMaximizeWindow: defineIpcRequest<boolean>()({ channel: 'window-toggle-maximize' }),
    closeWindow: defineIpcRequest()({ channel: 'window-close' }),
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
    // Keep omitted fields omitted so settings defaults cannot overwrite stored values.
    patchSettings: defineIpcRequest<AppSettings>()({
        channel: 'patch-settings',
        input: z.custom<Partial<AppSettings>>(value => settingsPatch.safeParse(value).success),
    }),

    // Feed and email import
    // Starts an import or joins the active import until it settles.
    triggerEmailImport: defineIpcRequest()({
        channel: 'trigger-email-import',
        input: z.object({ trigger: emailImportTriggerSchema }),
    }),
    cancelEmailImport: defineIpcEvent()({ channel: 'email-import-abort' }),
    loadFeed: defineIpcRequest<HydratedFeedItem[] | FeedLoadError>()({
        channel: 'load-feed',
        input: z.object({ index: offset, count: offset, excludedIds: z.array(text).optional() }),
    }),
    hasFeed: defineIpcRequest<boolean>()({ channel: 'has-feed' }),
    markFeedItemViewed: defineIpcRequest()({
        channel: 'mark-feed-item-viewed',
        input: z.object({
            id: text,
            type: bandcampTralbumFeedItem.shape.type,
            isSnoozed: z.boolean().optional(),
        }),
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
    cancelScan: defineIpcEvent()({ channel: 'library:cancel-scan' }),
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
        input: artistId.extend({ window: browseWindow }),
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
            query: z.object({ genreId: text, kind: z.enum(['artists', 'recordLabels']) }),
            window: browseWindow,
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
        input: recordLabelId.extend({ window: browseWindow }),
    }),
    querySongs: defineIpcRequest<SongWindowResult>()({
        channel: 'library:query-songs',
        input: z.object({
            query: z.object({
                search: text,
                sort: z.object({ field: z.enum(SongSortField), direction }),
                filter: songFilter,
            }),
            window: browseWindow,
        }),
    }),
    // Filter labels change less often than the viewport and travel separately from rows.
    describeSongFilter: defineIpcRequest<SongFilterDescription>()({
        channel: 'library:describe-song-filter',
        input: z.object({ filter: songFilter }),
    }),
    queryAlbums: defineIpcRequest<AlbumWindowResult>()({
        channel: 'library:query-albums',
        input: z.object({
            query: z.object({
                search: text,
                appearanceArtistId: text.optional(),
                sort: z.object({ field: z.enum(AlbumSortField), direction }),
                filter: albumFilter,
            }),
            window: browseWindow,
        }),
    }),
    describeAlbumFilter: defineIpcRequest<AlbumFilterDescription>()({
        channel: 'library:describe-album-filter',
        input: z.object({ filter: albumFilter }),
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
    // The Rust worker validates fields and distinguishes omitted fields from explicit nulls.
    writeMetadata: defineIpcRequest<SongMetadata>()({
        channel: 'metadata:write',
        input: z.object({
            path: text,
            update: z.custom<SongMetadataUpdate>(value => metadataUpdate.safeParse(value).success),
        }),
        developmentOnly: true,
    }),
} satisfies IpcOperations

/** Named subscriptions for messages sent by the main process. */
export const rendererOperations = {
    onEmailImportProgress: defineIpcEvent<EmailImportProgressUpdate>()({ channel: 'email-import-progress' }),
    onScanStatus: defineIpcEvent<LibraryScanStatusEvent>()({ channel: 'library:scan-status' }),
} satisfies IpcOperations

export type StartLibraryScanRequest = PayloadOf<typeof mainOperations.startScan>
export type QueryArtistsRequest = PayloadOf<typeof mainOperations.queryArtists>
export type QueryGenresRequest = PayloadOf<typeof mainOperations.queryGenres>
export type QueryGenreRelatedRequest = PayloadOf<typeof mainOperations.queryGenreRelated>
export type QueryRecordLabelsRequest = PayloadOf<typeof mainOperations.queryRecordLabels>
export type QueryRecordLabelArtistsRequest = PayloadOf<typeof mainOperations.queryRecordLabelArtists>
export type QuerySongsRequest = PayloadOf<typeof mainOperations.querySongs>
export type QueryAlbumsRequest = PayloadOf<typeof mainOperations.queryAlbums>

export type MainIpcContract = ByChannel<typeof mainOperations>
export type RendererIpcContract = ByChannel<typeof rendererOperations>

/** Sends a renderer event using its declared payload type. */
export function toRendererEmitter(webContents: WebContents) {
    return {
        send<T extends (typeof rendererOperations)[keyof typeof rendererOperations]>(
            operation: T,
            payload: PayloadOf<T>,
        ) {
            webContents.send(operation.channel, payload)
        },
    }
}
