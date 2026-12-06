import { isAbsolute } from 'node:path'
import {
    AlbumSortField,
    appSettingsSchema,
    bandcampTralbumFeedItem,
    emailImportTriggerSchema,
    LibraryBrowseIpcChannel,
    LibraryIpcChannel,
    MetadataIpcChannel,
    SongPresence,
    SongSortField,
    type AppSettings,
    type MainIpcContract,
    type PayloadOf,
    type SongMetadataUpdate,
} from '@release-maestro/core'
import { z } from 'zod'

const text = z.string()
const paths = z.array(text.refine(isAbsolute))
const offset = z.number().int().nonnegative()
// The repository clamps browse windows, including negative values from overscroll.
const window = z.object({ offset: z.number(), limit: z.number() })
const direction = z.enum(['asc', 'desc'])
const nameQuery = z.object({ search: text, sort: z.object({ field: z.literal('name'), direction }) })
const nameWindow = z.object({ query: nameQuery, window })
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

type InputSchemas = {
    [K in keyof MainIpcContract as [PayloadOf<MainIpcContract[K]>] extends [void] ? never : K]: z.ZodType<
        PayloadOf<MainIpcContract[K]>
    >
}

const settingsPatch = appSettingsSchema.partial()
const metadataUpdate = z.object({}).passthrough()

const schemas = {
    quit: z.number().int(),
    'open-url': text,
    'reveal-in-file-manager': text.refine(isAbsolute),
    'set-settings': appSettingsSchema,
    // Applying schema defaults here would overwrite fields omitted by the caller.
    'patch-settings': z.custom<Partial<AppSettings>>(value => settingsPatch.safeParse(value).success),
    'trigger-email-import': z.object({ trigger: emailImportTriggerSchema }),
    'load-feed': z.object({ index: offset, count: offset, excludedIds: z.array(text).optional() }),
    'mark-feed-item-viewed': z.object({
        id: text,
        type: bandcampTralbumFeedItem.shape.type,
        isSnoozed: z.boolean().optional(),
    }),
    [MetadataIpcChannel.read]: z.object({ path: text.refine(isAbsolute) }),
    // The Rust worker validates fields and distinguishes omitted fields from explicit nulls.
    [MetadataIpcChannel.write]: z.object({
        path: text.refine(isAbsolute),
        update: z.custom<SongMetadataUpdate>(value => metadataUpdate.safeParse(value).success),
    }),
    [LibraryIpcChannel.validateFolders]: z.object({ paths }),
    [LibraryIpcChannel.startScan]: z.object({
        trigger: z.enum(['manual', 'onboarding', 'debug']),
        paths: paths.optional(),
    }),
    [LibraryBrowseIpcChannel.queryArtists]: nameWindow,
    [LibraryBrowseIpcChannel.getArtistDetail]: artistId,
    [LibraryBrowseIpcChannel.queryArtistRecordLabels]: artistId.extend({ window }),
    [LibraryBrowseIpcChannel.queryGenres]: nameWindow,
    [LibraryBrowseIpcChannel.getGenreDetail]: z.object({ genreId: text }),
    [LibraryBrowseIpcChannel.queryGenreRelated]: z.object({
        query: z.object({ genreId: text, kind: z.enum(['artists', 'recordLabels']) }),
        window,
    }),
    [LibraryBrowseIpcChannel.queryRecordLabels]: nameWindow,
    [LibraryBrowseIpcChannel.getRecordLabelDetail]: recordLabelId,
    [LibraryBrowseIpcChannel.queryRecordLabelArtists]: recordLabelId.extend({ window }),
    [LibraryBrowseIpcChannel.querySongs]: z.object({
        query: z.object({
            search: text,
            sort: z.object({ field: z.enum(SongSortField), direction }),
            filter: songFilter,
        }),
        window,
    }),
    [LibraryBrowseIpcChannel.describeSongFilter]: z.object({ filter: songFilter }),
    [LibraryBrowseIpcChannel.queryAlbums]: z.object({
        query: z.object({
            search: text,
            appearanceArtistId: text.optional(),
            sort: z.object({ field: z.enum(AlbumSortField), direction }),
            filter: albumFilter,
        }),
        window,
    }),
    [LibraryBrowseIpcChannel.describeAlbumFilter]: z.object({ filter: albumFilter }),
    [LibraryBrowseIpcChannel.getAlbumDetail]: z.object({ albumId: text }),
} satisfies InputSchemas

export const ipcInput: Partial<Record<keyof MainIpcContract, z.ZodType>> = schemas
