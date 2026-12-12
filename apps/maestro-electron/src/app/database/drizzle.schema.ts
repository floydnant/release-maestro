import { EmailVendor, type ExternalRefs } from '@release-maestro/core'
import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

export type { ExternalRefs } from '@release-maestro/core'

export interface NormalizationIssue {
    type: NormalizationIssueType
    field: NormalizationIssueField
    value?: string
}
export const NormalizationIssueType = {
    ArtistMissing: 'ARTIST_MISSING',
    AlbumArtistMissing: 'ALBUM_ARTIST_MISSING',
    ArtistLooksMultiValue: 'ARTIST_LOOKS_MULTI_VALUE',
    TitleContainsArtistSeparator: 'TITLE_CONTAINS_ARTIST_SEPARATOR',
    ArtistEqualsLabel: 'ARTIST_EQUALS_LABEL',
    AlbumTitleMissing: 'ALBUM_TITLE_MISSING',
    GenreLooksMultiValue: 'GENRE_LOOKS_MULTI_VALUE',
    GenreMissing: 'GENRE_MISSING',
    AlbumArtistLooksMultiValue: 'ALBUM_ARTIST_LOOKS_MULTI_VALUE',
} as const
export type NormalizationIssueType = (typeof NormalizationIssueType)[keyof typeof NormalizationIssueType]

export const NormalizationIssueField = {
    Artist: 'ARTIST',
    AlbumArtist: 'ALBUM_ARTIST',
    Title: 'TITLE',
    Genre: 'GENRE',
    Label: 'LABEL',
    AlbumTitle: 'ALBUM_TITLE',
} as const
export type NormalizationIssueField = (typeof NormalizationIssueField)[keyof typeof NormalizationIssueField]

export const NormalizationIssueEntityType = {
    Song: 'SONG',
} as const
export type NormalizationIssueEntityType =
    (typeof NormalizationIssueEntityType)[keyof typeof NormalizationIssueEntityType]

export const NormalizationIssueStatus = {
    Open: 'OPEN',
    Dismissed: 'DISMISSED',
    Resolved: 'RESOLVED',
    Disappeared: 'DISAPPEARED',
} as const
export type NormalizationIssueStatus =
    (typeof NormalizationIssueStatus)[keyof typeof NormalizationIssueStatus]

export const feedItemsTable = sqliteTable(
    'feed_items',
    {
        id: text('id').primaryKey(),
        ingestedAt: integer('ingested_at', { mode: 'timestamp' }).notNull(),
        eventDate: integer('event_date', { mode: 'timestamp' }).notNull(),
        /** The newest event covered by a merge may be later than the email the item still shows. */
        latestMergedEventAt: integer('latest_merged_event_at', { mode: 'timestamp' }),
        isSnoozed: integer('is_snoozed', { mode: 'boolean' }).notNull(),
        lastViewedAt: integer('last_viewed_at', { mode: 'timestamp' }),
        type: text('type').notNull(),
        dedupeIdentifier: text('dedupe_identifier').notNull(),
        data: text('data', { mode: 'json' }).notNull(),
        source: text('source', { mode: 'json' }).notNull(),
    },
    table => [uniqueIndex('feed_item_type_dedupe_identifier_key').on(table.type, table.dedupeIdentifier)],
)

/**
 * The normalized release URLs each feed item answers to: its own release, its announcement, and
 * every URL bought through it. Each URL belongs to one item. Import finds an existing item through
 * these rows, and purchases reach their item through them.
 */
export const feedReleaseUrlsTable = sqliteTable(
    'feed_release_urls',
    {
        url: text('url').primaryKey(),
        /** The Bandcamp page a custom address redirected to, which may have a different track slug. */
        bandcampUrl: text('bandcamp_url'),
        feedItemId: text('feed_item_id')
            .notNull()
            .references(() => feedItemsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    },
    table => [index('feed_release_urls_feed_item_id_idx').on(table.feedItemId)],
)

/** A Bandcamp listener named in a purchase notification, identified by their profile URL. */
export const feedFansTable = sqliteTable(
    'feed_fans',
    {
        id: text('id').primaryKey(),
        profileUrl: text('profile_url').notNull(),
        name: text('name').notNull(),
        imageUrl: text('image_url'),
        /** Photos can be absent, so the latest photo and name may come from different emails. */
        imageReportedAt: integer('image_reported_at', { mode: 'timestamp' }),
        reportedAt: integer('reported_at', { mode: 'timestamp' })
            .notNull()
            .default(sql`0`),
    },
    table => [uniqueIndex('feed_fans_profile_url_key').on(table.profileUrl)],
)

/** A fan bought an album or a track. Each pair is stored once, however many notifications report it. */
export const feedPurchasesTable = sqliteTable(
    'feed_purchases',
    {
        fanId: text('fan_id')
            .notNull()
            .references(() => feedFansTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        /** The normalized URL that was bought; `feed_release_urls` names its feed item. */
        boughtUrl: text('bought_url').notNull(),
        /** The title the notification gave the purchase, kept for listings without the release page. */
        boughtTitle: text('bought_title'),
        /** When the first notification reporting this purchase was received. */
        firstReportedAt: integer('first_reported_at', { mode: 'timestamp' }).notNull(),
    },
    table => [
        primaryKey({ columns: [table.fanId, table.boughtUrl] }),
        index('feed_purchases_bought_url_idx').on(table.boughtUrl),
    ],
)

export const feedItemHistoryEntriesTable = sqliteTable('feed_item_history_entries', {
    id: text('id').primaryKey(),
    ts: integer('ts', { mode: 'timestamp' }).notNull(),
    feedItemId: text('feed_item_id')
        .notNull()
        .references(() => feedItemsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
})

/**
 * How far each mailbox has been imported: the newest "date received" a completed import covered.
 * The next import of that mailbox only exports mail received from around then on.
 */
export const feedEmailImportCheckpointsTable = sqliteTable(
    'feed_email_import_checkpoints',
    {
        vendor: text('vendor').$type<EmailVendor>().notNull(),
        mailboxName: text('mailbox_name').notNull(),
        newestReceivedAt: integer('newest_received_at', { mode: 'timestamp' }).notNull(),
    },
    table => [primaryKey({ columns: [table.vendor, table.mailboxName] })],
)

export const recordLabelsTable = sqliteTable(
    'record_labels',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
        /** Legacy data may retain obsolete refs; record label detail derives links from song tags. */
        externalRefs: text('external_refs', { mode: 'json' }).$type<ExternalRefs>().notNull().default({}),
    },
    table => [uniqueIndex('record_labels_name_key').on(table.name)],
)

export const artistsTable = sqliteTable(
    'artists',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
        sortName: text('sort_name'),
        /** Legacy data may contain misattributed refs. Artist detail derives links from song credits. */
        externalRefs: text('external_refs', { mode: 'json' }).$type<ExternalRefs>().notNull().default({}),
    },
    table => [uniqueIndex('artists_name_key').on(table.name)],
)

export const genresTable = sqliteTable(
    'genres',
    {
        id: text('id').primaryKey(),
        name: text('name').notNull(),
    },
    table => [uniqueIndex('genres_name_key').on(table.name)],
)

export const albumsTable = sqliteTable(
    'albums',
    {
        id: text('id').primaryKey(),
        identityKey: text('identity_key').notNull(),
        title: text('title').notNull(),
        artistText: text('artist_text'),
        year: integer('year'),
        date: text('date'),
        catalogNumber: text('catalog_number'),
        coverPath: text('cover_path'),
        externalRefs: text('external_refs', { mode: 'json' }).$type<ExternalRefs>().notNull().default({}),
        recordLabelId: text('record_label_id').references(() => recordLabelsTable.id, {
            onDelete: 'set null',
            onUpdate: 'cascade',
        }),
        /**
         * The record label's name, denormalized off `record_labels` the same way
         * `songs.record_label_text` is. The albums grid sorts and searches on it, and
         * an `ORDER BY` that reaches through a join cannot use an index on `albums`.
         */
        recordLabelText: text('record_label_text'),
        /**
         * When the album arrived: the newest `songs.created_at` across its songs.
         *
         * Denormalized because the grid orders by it: a `MAX` over the album's songs is
         * an aggregate, and an `ORDER BY` that evaluates one per album cannot serve the
         * first window without touching every record. Nullable because a song's
         * `created_at` is, and an album whose files carry no creation time has no date to
         * stand on.
         */
        dateAdded: integer('date_added', { mode: 'timestamp_ms' }),
    },
    table => [
        uniqueIndex('albums_identity_key_key').on(table.identityKey),
        index('albums_record_label_id_idx').on(table.recordLabelId),

        // One index per sortable browse column, `id` included as the ORDER BY's
        // tiebreaker — the same rule and the same reasoning as `songs` below.
        index('albums_title_idx').on(table.title, table.id),
        index('albums_artist_text_idx').on(table.artistText, table.id),
        index('albums_year_idx').on(table.year, table.id),
        index('albums_record_label_text_idx').on(table.recordLabelText, table.id),
        index('albums_date_added_idx').on(table.dateAdded, table.id),
    ],
)

export const songsTable = sqliteTable(
    'songs',
    {
        id: text('id').primaryKey(),
        path: text('path').notNull(),
        fileName: text('file_name').notNull(),
        size: integer('size').notNull(),
        modifiedAt: integer('modified_at', { mode: 'timestamp_ms' }).notNull(),
        createdAt: integer('created_at', { mode: 'timestamp_ms' }),
        addedAt: integer('added_at', { mode: 'timestamp_ms' }),
        /** First observation of the path, independent of Added. Null means unknown. */
        firstSeenAt: integer('first_seen_at', { mode: 'timestamp_ms' }),
        /** First observation of this fingerprint since the last successful read. */
        fingerprintSeenAt: integer('fingerprint_seen_at', { mode: 'timestamp_ms' }),
        /** Discovery time of replacement bytes, confirmed by a later successful read. */
        replacedAt: integer('replaced_at', { mode: 'timestamp_ms' }),
        /** Includes successful probes of originals outside the configured folders. */
        lastAvailableAt: integer('last_available_at', { mode: 'timestamp_ms' })
            .notNull()
            .default(sql`0`),
        fileFingerprint: text('file_fingerprint').notNull(),
        scannedFileFingerprint: text('scanned_file_fingerprint'),
        coverNeedsRefresh: integer('cover_retry_pending', { mode: 'boolean' }).notNull().default(false),
        present: integer('present', { mode: 'boolean' }).notNull().default(true),
        lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
        lastScannedAt: integer('last_scanned_at', { mode: 'timestamp_ms' }),

        rawTitle: text('raw_title'),
        rawArtist: text('raw_artist'),
        rawAlbumTitle: text('raw_album_title'),
        rawAlbumArtist: text('raw_album_artist'),
        rawGenre: text('raw_genre'),
        rawRecordLabel: text('raw_record_label'),

        title: text('title').notNull(),
        artistText: text('artist_text'),
        albumTitle: text('album_title'),
        albumArtistText: text('album_artist_text'),
        genreText: text('genre_text'),
        recordLabelText: text('record_label_text'),
        catalogNumber: text('catalog_number'),
        year: integer('year'),
        trackNumber: integer('track_number'),
        discNumber: integer('disc_number'),
        discTotal: integer('disc_total'),
        trackTotal: integer('track_total'),
        comment: text('comment'),
        musicalKey: text('musical_key'),
        bpm: real('bpm'),
        energy: text('energy'),
        lyrics: text('lyrics'),
        date: text('date'),
        coverPath: text('cover_path'),

        duration: real('duration'),
        overallBitrate: integer('overall_bitrate'),
        audioBitrate: integer('audio_bitrate'),
        sampleRate: integer('sample_rate'),
        bitDepth: integer('bit_depth'),
        channels: integer('channels'),
        tagType: text('tag_type'),
        codec: text('codec'),

        metadataHash: text('metadata_hash'),
        contentHash: text('content_hash'),
        // A proven rename whose identity merge is waiting for a complete scan.
        moveOriginId: text('move_origin_id'),
        /** A cancelled scan left possible coexistence with a copy unchecked. */
        lastUnverifiedAt: integer('last_unverified_at', { mode: 'timestamp_ms' }),
        /** Last extracted values, separate from references retained through a move. */
        tagExternalRefs: text('tag_external_refs', { mode: 'json' }).$type<ExternalRefs>(),
        /**
         * Which revision of the normaliser produced this row's derived columns. Null
         * for rows written before the column existed, which is why a version mismatch
         * and a null both mean "re-read this file" — see `NORMALIZER_VERSION`.
         */
        normalizerVersion: integer('normalizer_version'),
        /** Revision of the Rust tag extractor that produced this row. Null means re-read. */
        extractorVersion: text('extractor_version'),
        externalRefs: text('external_refs', { mode: 'json' }).$type<ExternalRefs>().notNull().default({}),
        albumId: text('album_id').references(() => albumsTable.id, {
            onDelete: 'set null',
            onUpdate: 'cascade',
        }),
    },
    table => [
        uniqueIndex('songs_path_key').on(table.path),
        index('songs_present_idx').on(table.present),
        index('songs_file_fingerprint_idx').on(table.fileFingerprint),
        index('songs_content_hash_size_idx').on(table.contentHash, table.size),
        index('songs_size_idx').on(table.size),
        index('songs_move_origin_idx').on(table.moveOriginId),
        index('songs_album_id_idx').on(table.albumId),

        // One index per sortable browse column. Browse queries move windows through an
        // indexed ORDER BY with a deep OFFSET (ADR 0004); without these, SQLite
        // builds a temp B-tree over the whole table on every window. Adding a
        // sortable column to a browse table is therefore a schema change.
        //
        // Each carries `id` as a second column because the browse ORDER BY ends in
        // `id` to keep windows disjoint when sort values tie. Indexing the column
        // alone would leave that last term to a temp B-tree and give back most of
        // what the index was for.
        index('songs_title_idx').on(table.title, table.id),
        index('songs_artist_text_idx').on(table.artistText, table.id),
        index('songs_album_title_idx').on(table.albumTitle, table.id),
        index('songs_genre_text_idx').on(table.genreText, table.id),
        index('songs_record_label_text_idx').on(table.recordLabelText, table.id),
        index('songs_year_idx').on(table.year, table.id),
        index('songs_bpm_idx').on(table.bpm, table.id),
        index('songs_musical_key_idx').on(table.musicalKey, table.id),
        index('songs_duration_idx').on(table.duration, table.id),
        index('songs_added_at_idx').on(table.addedAt, table.id),
        index('songs_track_number_idx').on(table.trackNumber, table.id),

        // Album detail uses disc order only when the tags establish multiple discs.
        index('songs_album_id_track_number_idx').on(table.albumId, table.trackNumber, table.id),
        index('songs_album_disc_track_idx').on(table.albumId, table.discNumber, table.trackNumber, table.id),
    ],
)

export const normalizationIssuesTable = sqliteTable(
    'normalization_issues',
    {
        id: text('id').primaryKey(),
        entityType: text('entity_type', {
            enum: Object.values(NormalizationIssueEntityType) as [
                NormalizationIssueEntityType,
                ...NormalizationIssueEntityType[],
            ],
        }).notNull(),
        entityId: text('entity_id').notNull(),
        issueType: text('issue_type', {
            enum: Object.values(NormalizationIssueType) as [
                NormalizationIssueType,
                ...NormalizationIssueType[],
            ],
        }).notNull(),
        field: text('field', {
            enum: Object.values(NormalizationIssueField) as [
                NormalizationIssueField,
                ...NormalizationIssueField[],
            ],
        }).notNull(),
        value: text('value'),
        fingerprint: text('fingerprint').notNull(),
        status: text('status', {
            enum: Object.values(NormalizationIssueStatus) as [
                NormalizationIssueStatus,
                ...NormalizationIssueStatus[],
            ],
        })
            .notNull()
            .default(NormalizationIssueStatus.Open),
        firstSeenAt: integer('first_seen_at', { mode: 'timestamp_ms' }).notNull(),
        lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
        closedAt: integer('closed_at', { mode: 'timestamp_ms' }),
        detectorVersion: integer('detector_version').notNull(),
    },
    table => [
        uniqueIndex('normalization_issues_entity_fingerprint_key').on(
            table.entityType,
            table.entityId,
            table.fingerprint,
        ),
        index('normalization_issues_entity_idx').on(table.entityType, table.entityId),
        index('normalization_issues_status_idx').on(table.status),
    ],
)

export const songArtistsTable = sqliteTable(
    'song_artists',
    {
        songId: text('song_id')
            .notNull()
            .references(() => songsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        artistId: text('artist_id')
            .notNull()
            .references(() => artistsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        role: text('role'),
        position: integer('position').notNull().default(0),
    },
    table => [
        primaryKey({ columns: [table.songId, table.artistId, table.position] }),
        index('song_artists_artist_id_idx').on(table.artistId),
    ],
)

export const songGenresTable = sqliteTable(
    'song_genres',
    {
        songId: text('song_id')
            .notNull()
            .references(() => songsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        genreId: text('genre_id')
            .notNull()
            .references(() => genresTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    },
    table => [
        primaryKey({ columns: [table.songId, table.genreId] }),
        index('song_genres_genre_id_idx').on(table.genreId),
    ],
)

export const albumArtistsTable = sqliteTable(
    'album_artists',
    {
        albumId: text('album_id')
            .notNull()
            .references(() => albumsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        artistId: text('artist_id')
            .notNull()
            .references(() => artistsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        role: text('role'),
        position: integer('position').notNull().default(0),
    },
    table => [
        primaryKey({ columns: [table.albumId, table.artistId, table.position] }),
        index('album_artists_artist_id_idx').on(table.artistId),
    ],
)

export const artistRawNamesTable = sqliteTable(
    'artist_raw_names',
    {
        id: text('id').primaryKey(),
        rawText: text('raw_text').notNull(),
        normalizedText: text('normalized_text'),
        resolutionType: text('resolution_type'),
        confidence: real('confidence'),
        confirmedByUser: integer('confirmed_by_user', { mode: 'boolean' }).notNull().default(false),
        firstSeenAt: integer('first_seen_at', { mode: 'timestamp_ms' }).notNull(),
        lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
        createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
        updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    },
    table => [
        uniqueIndex('artist_raw_names_raw_text_key').on(table.rawText),
        index('artist_raw_names_confirmed_idx').on(table.confirmedByUser),
    ],
)

export const artistRawNameArtistsTable = sqliteTable(
    'artist_raw_name_artists',
    {
        artistRawNameId: text('artist_raw_name_id')
            .notNull()
            .references(() => artistRawNamesTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        artistId: text('artist_id')
            .notNull()
            .references(() => artistsTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        position: integer('position').notNull(),
    },
    table => [
        primaryKey({ columns: [table.artistRawNameId, table.artistId, table.position] }),
        index('artist_raw_name_artists_artist_idx').on(table.artistId),
    ],
)

export const genreRawNamesTable = sqliteTable(
    'genre_raw_names',
    {
        id: text('id').primaryKey(),
        rawText: text('raw_text').notNull(),
        normalizedText: text('normalized_text'),
        resolutionType: text('resolution_type'),
        confidence: real('confidence'),
        confirmedByUser: integer('confirmed_by_user', { mode: 'boolean' }).notNull().default(false),
        firstSeenAt: integer('first_seen_at', { mode: 'timestamp_ms' }).notNull(),
        lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
        createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
        updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    },
    table => [
        uniqueIndex('genre_raw_names_raw_text_key').on(table.rawText),
        index('genre_raw_names_confirmed_idx').on(table.confirmedByUser),
    ],
)

export const genreRawNameGenresTable = sqliteTable(
    'genre_raw_name_genres',
    {
        genreRawNameId: text('genre_raw_name_id')
            .notNull()
            .references(() => genreRawNamesTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        genreId: text('genre_id')
            .notNull()
            .references(() => genresTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
        position: integer('position').notNull(),
    },
    table => [
        primaryKey({ columns: [table.genreRawNameId, table.genreId, table.position] }),
        index('genre_raw_name_genres_genre_idx').on(table.genreId),
    ],
)

export type DbFeedItem = typeof feedItemsTable.$inferSelect
export type DbFeedItemHistoryEntry = typeof feedItemHistoryEntriesTable.$inferSelect
export type DbSong = typeof songsTable.$inferSelect
export type DbArtist = typeof artistsTable.$inferSelect
export type DbAlbum = typeof albumsTable.$inferSelect
export type DbGenre = typeof genresTable.$inferSelect
export type DbRecordLabel = typeof recordLabelsTable.$inferSelect
