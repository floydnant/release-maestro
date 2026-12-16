import { coverArtUrl } from '../../cover-art-url'
import type {
    QueryArtistsRequest,
    ArtistWindowResult,
    ArtistDetailResult,
    ArtistRecordLabelWindowResult,
    QueryGenresRequest,
    GenreWindowResult,
    QueryRecordLabelsRequest,
    RecordLabelWindowResult,
    RecordLabelDetailResult,
    QueryRecordLabelArtistsRequest,
    RecordLabelArtistsWindowResult,
    GenreDetailResult,
    QueryGenreRelatedRequest,
    GenreRelatedWindowResult,
} from '@release-maestro/core'
import {
    AlbumSortField,
    BROWSE_WINDOW_MAX_LIMIT,
    ExternalRefKeys,
    SongPresence,
    SongSortField,
    type ExternalRefs,
    type AlbumDetailResult,
    type AlbumFilter,
    type AlbumFilterDescription,
    type AlbumQuery,
    type AlbumWindowResult,
    type ArtistCreditSegment,
    type BrowseWindow,
    type CatalogEntityRef,
    type QueryAlbumsRequest,
    type QuerySongsRequest,
    type SongDiscGroup,
    type SongFilter,
    type SongFilterDescription,
    type SongQuery,
    type SongWindowResult,
} from '@release-maestro/core'
import {
    and,
    asc,
    count,
    countDistinct,
    desc,
    eq,
    exists,
    inArray,
    isNotNull,
    isNull,
    or,
    max,
    not,
    sql,
    sum,
    type SQL,
} from 'drizzle-orm'
import { unionAll, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { DatabaseClient } from '../../database/database.client'
import {
    albumArtistsTable,
    albumsTable,
    artistRawNameArtistsTable,
    artistRawNamesTable,
    artistsTable,
    genresTable,
    recordLabelsTable,
    songArtistsTable,
    songGenresTable,
    songsTable,
} from '../../database/drizzle.schema'
import {
    albumSearchCondition,
    artistSearchCondition,
    genreSearchCondition,
    recordLabelSearchCondition,
    songSearchCondition,
} from './catalog-search'
import { mergeExternalRefs, relevantExternalRefsMap, stableHash } from './library-normalization'

/**
 * The library read side: windowed catalog queries (ADR 0004).
 *
 * Nothing here ever returns the whole catalog. A caller sends a {@link SongQuery}
 * plus a window and gets back the rows on screen and one total; the renderer holds
 * nothing else. Every ordering this supports is index-backed — see the
 * `mae-118-browse-sort-indexes` migration.
 *
 * Kept separate from `LibraryBackendRepository`, which is entirely scan lifecycle:
 * the write side ingests, this side reads, and they share only tables.
 */
export class LibraryBrowseRepository {
    constructor(private readonly database: Pick<DatabaseClient, 'db'>) {}

    queryArtists(request: QueryArtistsRequest): ArtistWindowResult {
        const { offset } = normalizeWindow(request.window)
        const total =
            this.database.db
                .select({ value: count() })
                .from(artistsTable)
                .where(artistSearchCondition(request.query.search))
                .get()?.value ?? 0
        if (offset >= total) return { rows: [], offset, total }
        const rows = this.artistWindowQuery(request).all()
        const stats = this.artistStats(rows.map(row => row.id))
        return { rows: rows.map(row => ({ ...row, ...stats.get(row.id)! })), offset, total }
    }

    artistWindowSql(request: QueryArtistsRequest): { sql: string; params: unknown[] } {
        return this.artistWindowQuery(request).toSQL()
    }

    private artistWindowQuery(request: QueryArtistsRequest) {
        const { offset, limit } = normalizeWindow(request.window)
        const direction = request.query.sort.direction == 'desc' ? desc : asc
        return this.database.db
            .select({ id: artistsTable.id, name: artistsTable.name })
            .from(artistsTable)
            .where(artistSearchCondition(request.query.search))
            .orderBy(direction(artistsTable.name))
            .limit(limit)
            .offset(offset)
    }

    getArtistDetail(artistId: string): ArtistDetailResult {
        const artist = this.database.db
            .select({ id: artistsTable.id, name: artistsTable.name })
            .from(artistsTable)
            .where(eq(artistsTable.id, artistId))
            .get()
        if (!artist) return null
        // Old scans may have copied a track artist's refs onto a different album artist.
        // Read from the source songs, and only attribute a tag when its credit resolves
        // to one artist. A split credit has no per-artist reference mapping yet.
        const songRefs = this.songArtistRefsQuery(artistId).all()
        const albumRefs = this.albumArtistRefsQuery(artistId).all()
        const externalRefs = mergeExternalRefs([
            ...songRefs.map(row => ({ [row.key]: [row.value] })),
            ...albumRefs.map(row => ({ [ExternalRefKeys.MusicBrainzArtistId]: [row.value] })),
        ])
        for (const values of Object.values(externalRefs)) values.sort()
        const stats = this.artistStats([artistId]).get(artistId)!
        const ownAlbums = this.database.db
            .selectDistinct({ albumId: albumArtistsTable.albumId })
            .from(albumArtistsTable)
            .where(eq(albumArtistsTable.artistId, artistId))
        const appearances = this.database.db
            .selectDistinct({ albumId: songsTable.albumId })
            .from(songArtistsTable)
            .innerJoin(songsTable, eq(songArtistsTable.songId, songsTable.id))
            .where(
                and(
                    eq(songArtistsTable.artistId, artistId),
                    isNotNull(songsTable.albumId),
                    not(inArray(songsTable.albumId, ownAlbums)),
                ),
            )
        const appearanceCount =
            this.database.db.select({ value: count() }).from(appearances.as('appearances')).get()?.value ?? 0
        const labels = this.artistRecordLabelIds(artistId).as('artist_labels')
        const recordLabelCount = this.database.db.select({ value: count() }).from(labels).get()?.value ?? 0
        return { ...artist, ...stats, externalRefs, appearanceCount, recordLabelCount }
    }

    artistExternalRefSql(artistId: string): { sql: string; params: unknown[] }[] {
        return [this.songArtistRefsQuery(artistId).toSQL(), this.albumArtistRefsQuery(artistId).toSQL()]
    }

    private songArtistRefsQuery(artistId: string) {
        const otherArtist = this.database.db
            .select({ id: songArtistsTable.artistId })
            .from(songArtistsTable)
            .where(
                and(
                    eq(songArtistsTable.songId, sql<string>`credited_song.song_id`),
                    not(eq(songArtistsTable.artistId, artistId)),
                ),
            )
        return this.database.db
            .selectDistinct({ key: sql<string>`ref_key.key`, value: sql<string>`ref_value.value` })
            .from(sql`${songArtistsTable} as credited_song`)
            .innerJoin(songsTable, eq(songsTable.id, sql<string>`credited_song.song_id`))
            .innerJoin(sql`json_each(${songsTable.externalRefs}) as ref_key`, sql`true`)
            .innerJoin(sql`json_each(ref_key.value) as ref_value`, sql`true`)
            .where(
                and(
                    eq(sql<string>`credited_song.artist_id`, artistId),
                    inArray(sql<string>`ref_key.key`, relevantExternalRefsMap.artists),
                    not(exists(otherArtist)),
                ),
            )
    }

    private albumArtistRefsQuery(artistId: string) {
        // An album may combine multiple independently resolved aliases. Only a
        // split of this song's own alias makes its reference ambiguous.
        const otherResolution = this.database.db
            .select({ id: artistRawNameArtistsTable.artistId })
            .from(artistRawNameArtistsTable)
            .where(
                and(
                    eq(artistRawNameArtistsTable.artistRawNameId, artistRawNamesTable.id),
                    not(eq(artistRawNameArtistsTable.artistId, artistId)),
                ),
            )
        const otherArtist = this.database.db
            .select({ id: albumArtistsTable.artistId })
            .from(albumArtistsTable)
            .where(
                and(
                    eq(albumArtistsTable.albumId, sql<string>`credited_album.album_id`),
                    not(eq(albumArtistsTable.artistId, artistId)),
                ),
            )
        return this.database.db
            .selectDistinct({ value: sql<string>`ref_value.value` })
            .from(
                sql`${albumArtistsTable} as credited_album indexed by ${sql.identifier('album_artists_artist_id_idx')}`,
            )
            .innerJoin(songsTable, eq(songsTable.albumId, sql<string>`credited_album.album_id`))
            .leftJoin(artistRawNamesTable, eq(artistRawNamesTable.rawText, songsTable.rawAlbumArtist))
            .leftJoin(
                sql`${artistRawNameArtistsTable} as resolution`,
                and(
                    eq(sql<string>`resolution.artist_raw_name_id`, artistRawNamesTable.id),
                    eq(sql<string>`resolution.artist_id`, artistId),
                ),
            )
            .innerJoin(sql`json_each(${songsTable.externalRefs}) as ref_key`, sql`true`)
            .innerJoin(sql`json_each(ref_key.value) as ref_value`, sql`true`)
            .where(
                and(
                    eq(sql<string>`credited_album.artist_id`, artistId),
                    inArray(sql<string>`ref_key.key`, relevantExternalRefsMap.albumArtists),
                    or(
                        and(isNotNull(sql`resolution.artist_id`), not(exists(otherResolution))),
                        // Older imports may have album credits but no raw name.
                        and(isNull(artistRawNamesTable.id), not(exists(otherArtist))),
                    ),
                ),
            )
    }

    private artistStats(ids: string[]) {
        type Stats = {
            songCount: number
            albumCount: number
            firstYear: number | null
            lastYear: number | null
        }
        const result = new Map<string, Stats>(
            ids.map(id => [id, { songCount: 0, albumCount: 0, firstYear: null, lastYear: null }]),
        )
        if (!ids.length) return result
        const songs = this.database.db
            .select({
                artistId: songArtistsTable.artistId,
                songCount: countDistinct(songArtistsTable.songId),
                firstYear: sql<number | null>`min(${songsTable.year})`,
                lastYear: sql<number | null>`max(${songsTable.year})`,
            })
            .from(songArtistsTable)
            .innerJoin(songsTable, eq(songArtistsTable.songId, songsTable.id))
            .where(inArray(songArtistsTable.artistId, ids))
            .groupBy(songArtistsTable.artistId)
            .all()
        const albums = this.database.db
            .select({
                artistId: albumArtistsTable.artistId,
                albumCount: countDistinct(albumArtistsTable.albumId),
            })
            .from(albumArtistsTable)
            .where(inArray(albumArtistsTable.artistId, ids))
            .groupBy(albumArtistsTable.artistId)
            .all()
        const albumYears = this.database.db
            .select({
                artistId: albumArtistsTable.artistId,
                firstYear: sql<number | null>`min(${songsTable.year})`,
                lastYear: sql<number | null>`max(${songsTable.year})`,
            })
            .from(albumArtistsTable)
            .innerJoin(songsTable, eq(songsTable.albumId, albumArtistsTable.albumId))
            .where(inArray(albumArtistsTable.artistId, ids))
            .groupBy(albumArtistsTable.artistId)
            .all()
        for (const { artistId, ...stats } of songs) Object.assign(result.get(artistId)!, stats)
        for (const { artistId, ...stats } of albums) Object.assign(result.get(artistId)!, stats)
        for (const { artistId, firstYear, lastYear } of albumYears) {
            const stats = result.get(artistId)!
            if (firstYear != null) stats.firstYear = Math.min(stats.firstYear ?? firstYear, firstYear)
            if (lastYear != null) stats.lastYear = Math.max(stats.lastYear ?? lastYear, lastYear)
        }
        return result
    }

    private artistRecordLabelIds(artistId: string) {
        return this.database.db
            .selectDistinct({ id: recordLabelsTable.id })
            .from(albumArtistsTable)
            .innerJoin(albumsTable, eq(albumArtistsTable.albumId, albumsTable.id))
            .innerJoin(recordLabelsTable, eq(albumsTable.recordLabelId, recordLabelsTable.id))
            .where(eq(albumArtistsTable.artistId, artistId))
    }

    queryArtistRecordLabels(artistId: string, window: BrowseWindow): ArtistRecordLabelWindowResult {
        const { offset, limit } = normalizeWindow(window)
        const members = this.artistRecordLabelIds(artistId).as('artist_labels')
        const total = this.database.db.select({ value: count() }).from(members).get()?.value ?? 0
        const rows = this.artistRecordLabelWindowQuery(artistId, window).all()
        return { rows, offset, total }
    }

    artistRecordLabelWindowSql(artistId: string, window: BrowseWindow): { sql: string; params: unknown[] } {
        return this.artistRecordLabelWindowQuery(artistId, window).toSQL()
    }

    private artistRecordLabelWindowQuery(artistId: string, window: BrowseWindow) {
        const { offset, limit } = normalizeWindow(window)
        return this.database.db
            .select({
                id: sql<string>`${recordLabelsTable.id}`,
                name: sql<string>`${recordLabelsTable.name}`,
            })
            .from(sql`${recordLabelsTable} indexed by ${sql.identifier('record_labels_name_key')}`)
            .where(inArray(recordLabelsTable.id, this.artistRecordLabelIds(artistId)))
            .orderBy(asc(recordLabelsTable.name))
            .limit(limit)
            .offset(offset)
    }

    queryRecordLabels(request: QueryRecordLabelsRequest): RecordLabelWindowResult {
        const { offset } = normalizeWindow(request.window)
        const where = recordLabelSearchCondition(request.query.search)
        const total =
            this.database.db.select({ value: count() }).from(recordLabelsTable).where(where).get()?.value ?? 0
        if (offset >= total) return { rows: [], offset, total }
        const rows = this.recordLabelWindowQuery(request).all()
        const stats = this.recordLabelStats(rows.map(row => row.id))
        return { rows: rows.map(row => ({ ...row, ...stats(row.id) })), offset, total }
    }

    recordLabelWindowSql(request: QueryRecordLabelsRequest): { sql: string; params: unknown[] } {
        return this.recordLabelWindowQuery(request).toSQL()
    }

    private recordLabelWindowQuery({ query, window }: QueryRecordLabelsRequest) {
        const { offset, limit } = normalizeWindow(window)
        const direction = query.sort.direction == 'desc' ? desc : asc
        return this.database.db
            .select({
                id: recordLabelsTable.id,
                name: recordLabelsTable.name,
            })
            .from(recordLabelsTable)
            .where(recordLabelSearchCondition(query.search))
            .orderBy(direction(recordLabelsTable.name))
            .limit(limit)
            .offset(offset)
    }

    getRecordLabelDetail(recordLabelId: string): RecordLabelDetailResult {
        const recordLabel = this.database.db
            .select({
                id: recordLabelsTable.id,
                name: recordLabelsTable.name,
            })
            .from(recordLabelsTable)
            .where(eq(recordLabelsTable.id, recordLabelId))
            .get()
        if (!recordLabel) return null
        const refs = this.database.db
            .selectDistinct({
                key: sql<keyof ExternalRefs>`ref_key.key`,
                value: sql<string>`ref_value.value`,
            })
            .from(sql`${songsTable} indexed by ${sql.identifier('songs_record_label_text_idx')}`)
            .innerJoin(sql`json_each(${songsTable.externalRefs}) as ref_key`, sql`true`)
            .innerJoin(sql`json_each(ref_key.value) as ref_value`, sql`true`)
            .where(
                and(
                    eq(songsTable.recordLabelText, recordLabel.name),
                    inArray(sql<string>`ref_key.key`, relevantExternalRefsMap.recordLabels),
                ),
            )
            .all()
        const externalRefs: ExternalRefs = {}
        for (const { key, value } of refs) {
            externalRefs[key] ??= []
            externalRefs[key].push(value)
        }
        for (const values of Object.values(externalRefs)) values.sort()
        return { ...recordLabel, externalRefs, ...this.recordLabelStats([recordLabelId])(recordLabelId) }
    }

    private recordLabelStats(ids: string[]) {
        if (ids.length == 0)
            return () => ({ albumCount: 0, songCount: 0, artistCount: 0, firstYear: null, lastYear: null })
        const albums = this.database.db
            .select({
                recordLabelId: albumsTable.recordLabelId,
                albumCount: count(),
                firstYear: sql<number | null>`min(${albumsTable.year})`,
                lastYear: sql<number | null>`max(${albumsTable.year})`,
            })
            .from(albumsTable)
            .where(inArray(albumsTable.recordLabelId, ids))
            .groupBy(albumsTable.recordLabelId)
            .all()
        const songs = this.database.db
            .select({
                recordLabelId: recordLabelsTable.id,
                songCount: countDistinct(songsTable.id),
                firstYear: sql<number | null>`min(${songsTable.year})`,
                lastYear: sql<number | null>`max(${songsTable.year})`,
            })
            .from(recordLabelsTable)
            .innerJoin(songsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
            .where(inArray(recordLabelsTable.id, ids))
            .groupBy(recordLabelsTable.id)
            .all()
        const albumArtists = this.database.db
            .select({ recordLabelId: albumsTable.recordLabelId, artistId: albumArtistsTable.artistId })
            .from(albumsTable)
            .innerJoin(albumArtistsTable, eq(albumArtistsTable.albumId, albumsTable.id))
            .where(inArray(albumsTable.recordLabelId, ids))
        const songArtists = this.database.db
            .select({ recordLabelId: recordLabelsTable.id, artistId: songArtistsTable.artistId })
            .from(recordLabelsTable)
            .innerJoin(songsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
            .innerJoin(songArtistsTable, eq(songArtistsTable.songId, songsTable.id))
            .where(inArray(recordLabelsTable.id, ids))
        // UNION ALL plus a distinct count: a plain UNION makes SQLite merge both branches in artist
        // order, which it gets by scanning all of album_artists instead of seeking the albums.
        const members = unionAll(albumArtists, songArtists).as('record_label_artist_members')
        const artistCounts = this.database.db
            .select({ recordLabelId: members.recordLabelId, artistCount: countDistinct(members.artistId) })
            .from(members)
            .groupBy(members.recordLabelId)
            .all()
        const byAlbum = new Map(albums.map(row => [row.recordLabelId, row]))
        const bySong = new Map(songs.map(row => [row.recordLabelId, row]))
        const byArtist = new Map(artistCounts.map(row => [row.recordLabelId, row.artistCount]))
        return (id: string) => {
            // Years span the label’s albums and songs; either can carry the only tagged year.
            const years = [byAlbum.get(id), bySong.get(id)]
                .flatMap(row => [row?.firstYear, row?.lastYear])
                .filter((year): year is number => year != null)
            return {
                albumCount: byAlbum.get(id)?.albumCount ?? 0,
                songCount: bySong.get(id)?.songCount ?? 0,
                artistCount: byArtist.get(id) ?? 0,
                firstYear: years.length ? Math.min(...years) : null,
                lastYear: years.length ? Math.max(...years) : null,
            }
        }
    }

    /**
     * Album artists of the record label's albums plus artists credited on songs tagged with the label.
     * UNION ALL, so it can repeat an artist: `IN` ignores repeats, and counts go through `countDistinct`.
     */
    private recordLabelArtistIds(recordLabelId: string) {
        const albumArtists = this.database.db
            .select({ artistId: albumArtistsTable.artistId })
            .from(albumsTable)
            .innerJoin(albumArtistsTable, eq(albumArtistsTable.albumId, albumsTable.id))
            .where(eq(albumsTable.recordLabelId, recordLabelId))
        const songArtists = this.database.db
            .select({ artistId: songArtistsTable.artistId })
            .from(recordLabelsTable)
            .innerJoin(songsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
            .innerJoin(songArtistsTable, eq(songArtistsTable.songId, songsTable.id))
            .where(eq(recordLabelsTable.id, recordLabelId))
        return unionAll(albumArtists, songArtists)
    }

    recordLabelArtistWindowSql(request: QueryRecordLabelArtistsRequest): { sql: string; params: unknown[] } {
        return this.recordLabelArtistWindowQuery(request).toSQL()
    }

    private recordLabelArtistWindowQuery({ recordLabelId, window }: QueryRecordLabelArtistsRequest) {
        const { offset, limit } = normalizeWindow(window)
        return this.database.db
            .select({ id: sql<string>`${artistsTable.id}`, name: sql<string>`${artistsTable.name}` })
            .from(sql`${artistsTable} indexed by ${sql.identifier('artists_name_key')}`)
            .where(inArray(artistsTable.id, this.recordLabelArtistIds(recordLabelId)))
            .orderBy(asc(artistsTable.name))
            .limit(limit)
            .offset(offset)
    }

    queryRecordLabelArtists(request: QueryRecordLabelArtistsRequest): RecordLabelArtistsWindowResult {
        const { recordLabelId } = request
        const { offset } = normalizeWindow(request.window)
        const members = this.recordLabelArtistIds(recordLabelId).as('record_label_artists')
        const total =
            this.database.db
                .select({ value: countDistinct(members.artistId) })
                .from(members)
                .get()?.value ?? 0
        const rows = this.recordLabelArtistWindowQuery(request).all()
        const credited =
            rows.length == 0
                ? []
                : this.database.db
                      .selectDistinct({ artistId: songArtistsTable.artistId })
                      .from(recordLabelsTable)
                      .innerJoin(songsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
                      .innerJoin(songArtistsTable, eq(songArtistsTable.songId, songsTable.id))
                      .where(
                          and(
                              eq(recordLabelsTable.id, recordLabelId),
                              inArray(
                                  songArtistsTable.artistId,
                                  rows.map(row => row.id),
                              ),
                          ),
                      )
                      .all()
        const creditedIds = new Set(credited.map(row => row.artistId))
        const albumCredited =
            rows.length == 0
                ? []
                : this.database.db
                      .selectDistinct({ artistId: albumArtistsTable.artistId })
                      .from(albumsTable)
                      .innerJoin(albumArtistsTable, eq(albumArtistsTable.albumId, albumsTable.id))
                      .where(
                          and(
                              eq(albumsTable.recordLabelId, recordLabelId),
                              inArray(
                                  albumArtistsTable.artistId,
                                  rows.map(row => row.id),
                              ),
                          ),
                      )
                      .all()
        const albumCreditedIds = new Set(albumCredited.map(row => row.artistId))
        return {
            rows: rows.map(row => ({
                ...row,
                hasSongCredits: creditedIds.has(row.id),
                hasAlbumCredits: albumCreditedIds.has(row.id),
            })),
            offset,
            total,
        }
    }

    queryGenres(request: QueryGenresRequest): GenreWindowResult {
        const { offset } = normalizeWindow(request.window)
        const total =
            this.database.db
                .select({ value: count() })
                .from(genresTable)
                .where(genreSearchCondition(request.query.search))
                .get()?.value ?? 0
        const rows = this.genreWindowQuery(request).all()
        const counts = this.genreCounts(rows.map(row => row.id))
        return {
            rows: rows.map(row => {
                const { songCount, artistCount, albumCount } = counts(row.id)
                return { ...row, songCount, artistCount, albumCount }
            }),
            offset,
            total,
        }
    }

    /** The production window statement, exposed for index-plan verification. */
    genreWindowSql(request: QueryGenresRequest): { sql: string; params: unknown[] } {
        return this.genreWindowQuery(request).toSQL()
    }

    private genreWindowQuery({ query, window }: QueryGenresRequest) {
        const { offset, limit } = normalizeWindow(window)
        const direction = query.sort.direction == 'desc' ? desc : asc
        // Name is unique, so it is already a stable ordering without an id tiebreaker.
        return this.database.db
            .select({ id: genresTable.id, name: genresTable.name })
            .from(genresTable)
            .where(genreSearchCondition(query.search))
            .orderBy(direction(genresTable.name))
            .limit(limit)
            .offset(offset)
    }

    getGenreDetail(genreId: string): GenreDetailResult {
        const genre = this.database.db
            .select({ id: genresTable.id, name: genresTable.name })
            .from(genresTable)
            .where(eq(genresTable.id, genreId))
            .get()
        return genre ? { ...genre, ...this.genreCounts([genreId])(genreId) } : null
    }

    private genreCounts(genreIds: string[]) {
        // Two aggregates per window, not per row. Separate aggregates avoid
        // multiplying every song by its artist credits. Only visible IDs are counted.
        const songs = this.database.db
            .select({
                genreId: songGenresTable.genreId,
                songCount: count(),
                albumCount: countDistinct(songsTable.albumId),
                recordLabelCount: countDistinct(recordLabelsTable.id),
            })
            .from(songGenresTable)
            .innerJoin(songsTable, eq(songGenresTable.songId, songsTable.id))
            .leftJoin(recordLabelsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
            .where(inArray(songGenresTable.genreId, genreIds))
            .groupBy(songGenresTable.genreId)
            .all()
        const artists = this.database.db
            .select({ genreId: songGenresTable.genreId, value: countDistinct(songArtistsTable.artistId) })
            .from(songGenresTable)
            .innerJoin(songArtistsTable, eq(songArtistsTable.songId, songGenresTable.songId))
            .where(inArray(songGenresTable.genreId, genreIds))
            .groupBy(songGenresTable.genreId)
            .all()
        const songsByGenre = new Map(songs.map(row => [row.genreId, row]))
        const artistsByGenre = new Map(artists.map(row => [row.genreId, row.value]))
        return (genreId: string) => ({
            songCount: songsByGenre.get(genreId)?.songCount ?? 0,
            albumCount: songsByGenre.get(genreId)?.albumCount ?? 0,
            artistCount: artistsByGenre.get(genreId) ?? 0,
            recordLabelCount: songsByGenre.get(genreId)?.recordLabelCount ?? 0,
        })
    }

    queryGenreRelated(request: QueryGenreRelatedRequest): GenreRelatedWindowResult {
        const { offset } = normalizeWindow(request.window)
        const members = this.genreRelatedMembers(request.query).as('genre_members')
        const total = this.database.db.select({ value: count() }).from(members).get()?.value ?? 0
        const rows = this.genreRelatedWindowQuery(request).all()
        return { rows, offset, total }
    }

    /** The production related window statement, exposed for index-plan verification. */
    genreRelatedWindowSql(request: QueryGenreRelatedRequest): { sql: string; params: unknown[] } {
        return this.genreRelatedWindowQuery(request).toSQL()
    }

    private genreRelatedWindowQuery({ query, window }: QueryGenreRelatedRequest) {
        const { offset, limit } = normalizeWindow(window)
        const table = query.kind === 'artists' ? artistsTable : recordLabelsTable
        const nameIndex = query.kind === 'artists' ? 'artists_name_key' : 'record_labels_name_key'
        return (
            this.database.db
                .select({ id: sql<string>`${table.id}`, name: sql<string>`${table.name}` })
                // Preserve ADR 0004's indexed ordering. Without the hint, SQLite chooses
                // primary-key probes for IN and builds a temporary ordering. The uncorrelated
                // membership set is built once, not by probing song links per candidate name.
                .from(sql`${table} indexed by ${sql.identifier(nameIndex)}`)
                .where(inArray(table.id, this.genreRelatedMembers(query)))
                .orderBy(asc(table.name))
                .limit(limit)
                .offset(offset)
        )
    }

    private genreRelatedMembers(query: QueryGenreRelatedRequest['query']) {
        const db = this.database.db
        switch (query.kind) {
            case 'artists':
                return db
                    .selectDistinct({ id: songArtistsTable.artistId })
                    .from(songGenresTable)
                    .innerJoin(songArtistsTable, eq(songArtistsTable.songId, songGenresTable.songId))
                    .where(eq(songGenresTable.genreId, query.genreId))
            case 'recordLabels':
                return db
                    .selectDistinct({ id: recordLabelsTable.id })
                    .from(songGenresTable)
                    .innerJoin(songsTable, eq(songGenresTable.songId, songsTable.id))
                    .innerJoin(recordLabelsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
                    .where(eq(songGenresTable.genreId, query.genreId))
            default: {
                const unhandled: never = query.kind
                throw new Error(`Unknown genre related kind: ${unhandled}`)
            }
        }
    }

    querySongs({ query, window }: QuerySongsRequest): SongWindowResult {
        // One read transaction keeps boundaries, count and rows on the same snapshot,
        // including when another SQLite connection commits during this request.
        return this.database.db.transaction(() => {
            const where = this.songConditions(query)
            const { offset } = normalizeWindow(window)

            const groups = this.songDiscGroups(query)
            const metadata = discWindowMetadata(groups, offset)
            const total =
                this.database.db.select({ value: count() }).from(songsTable).where(where).get()?.value ?? 0

            // Skip the row query entirely when the window starts past the end — a stale
            // viewport request after a filter narrows the result set is routine, not an error.
            if (offset >= total) return { rows: [], offset, total, metadata }

            const rows = this.songWindowQuery({ query, window }, groups).all()

            const songIds = rows.map(row => row.id)
            const creditsBySong = this.artistCredits(songIds)
            const genresBySong = this.genres(songIds)
            const coversByAlbum = this.albumCovers(
                rows.flatMap(row => (row.coverPath == null && row.albumId != null ? [row.albumId] : [])),
            )

            return {
                rows: rows.map(row => ({
                    id: row.id,
                    path: row.path,
                    present: row.present,
                    title: row.title,
                    // A track without embedded art still belongs to an album that has some.
                    coverUrl: coverArtUrl(
                        row.coverPath ??
                            (row.albumId == null ? null : (coversByAlbum.get(row.albumId) ?? null)),
                    ),
                    artistText: row.artistText,
                    artistCredit: creditsBySong.get(row.id) ?? [],
                    albumId: row.albumId,
                    albumTitle: row.albumTitle,
                    trackNumber: row.trackNumber,
                    discNumber: row.discNumber,
                    genreText: row.genreText,
                    genres: genresBySong.get(row.id) ?? [],
                    recordLabelId: row.recordLabelId,
                    recordLabelText: row.recordLabelText,
                    year: row.year,
                    bpm: row.bpm,
                    musicalKey: row.musicalKey,
                    duration: row.duration,
                    dateAdded: row.addedAt?.getTime() ?? null,
                })),
                offset,
                total,
                metadata,
            }
        })
    }

    private discStats(where: SQL | undefined) {
        return this.database.db
            .select({
                discNumber: songsTable.discNumber,
                songCount: count(),
                trackTotal: max(songsTable.trackTotal),
                discTotal: max(songsTable.discTotal),
            })
            .from(songsTable)
            .where(where)
            .groupBy(songsTable.discNumber)
            .orderBy(asc(songsTable.discNumber))
            .all()
    }

    private songDiscGroups(query: SongQuery): SongDiscGroup[] {
        if (query.sort.field != SongSortField.trackNumber || query.filter.albumIds?.length != 1) return []
        const discs = this.discStats(this.songConditions(query))
        const multiDisc = discs.some(row => (row.discTotal ?? 0) > 1 || (row.discNumber ?? 0) > 1)
        if (!multiDisc) return []
        if (query.sort.direction == 'desc') discs.reverse()
        let startIndex = 0
        return discs.map(row => {
            const group = {
                discNumber: row.discNumber,
                songCount: row.songCount,
                // Unassigned songs may belong to any numbered disc.
                trackTotal: row.discNumber == null ? null : row.trackTotal,
                startIndex,
            }
            startIndex += row.songCount
            return group
        })
    }

    /**
     * The SQL the window above actually runs, for `EXPLAIN QUERY PLAN`.
     *
     * Exposed for the scale check, which is the only test that can catch a missing
     * index and so has to explain the *real* query. Explaining a hand-built stand-in
     * would let a predicate or a join that defeats the ordering index pass, which is
     * precisely the failure the check exists to catch.
     */
    songWindowSql(request: QuerySongsRequest): { sql: string; params: unknown[] } {
        return this.songWindowQuery(request, this.songDiscGroups(request.query)).toSQL()
    }

    /**
     * The window's rows, with album cover fallback and the song's record label.
     * Resolve the record label from the same text used for display and ordering.
     *
     * The album join is `LEFT` on purpose — a song need not belong to one, and an
     * inner join would silently drop every album-less song out of the library.
     */
    private songWindowQuery({ query, window }: QuerySongsRequest, discGroups: SongDiscGroup[]) {
        const { offset, limit } = normalizeWindow(window)

        return this.database.db
            .select({
                id: songsTable.id,
                path: songsTable.path,
                present: songsTable.present,
                title: songsTable.title,
                coverPath: songsTable.coverPath,
                artistText: songsTable.artistText,
                albumId: songsTable.albumId,
                albumTitle: songsTable.albumTitle,
                trackNumber: songsTable.trackNumber,
                discNumber: songsTable.discNumber,
                genreText: songsTable.genreText,
                recordLabelId: recordLabelsTable.id,
                recordLabelText: songsTable.recordLabelText,
                year: songsTable.year,
                bpm: songsTable.bpm,
                musicalKey: songsTable.musicalKey,
                duration: songsTable.duration,
                addedAt: songsTable.addedAt,
            })
            .from(songsTable)
            .leftJoin(albumsTable, eq(songsTable.albumId, albumsTable.id))
            .leftJoin(recordLabelsTable, eq(songsTable.recordLabelText, recordLabelsTable.name))
            .where(this.songConditions(query))
            .orderBy(...this.songOrdering(query.sort, discGroups))
            .limit(limit)
            .offset(offset)
    }

    /**
     * Resolve the entity ids in a filter to display names for the filter bar's chips.
     * Ids that no longer resolve are simply absent from the result, so a stale URL
     * degrades to a narrower chip set rather than to an error.
     */
    describeSongFilter(filter: SongFilter): SongFilterDescription {
        return {
            artists: this.entityNames(artistsTable, artistsTable.name, filter.artistIds),
            genres: this.entityNames(genresTable, genresTable.name, filter.genreIds),
            recordLabels: this.entityNames(recordLabelsTable, recordLabelsTable.name, filter.recordLabelIds),
            albums: this.entityNames(albumsTable, albumsTable.title, filter.albumIds),
        }
    }

    /**
     * Filter + search as one `WHERE`. Entity filters are `EXISTS` subqueries against
     * the join tables rather than joins on the main query, so a song matching two of
     * the selected artists still counts once — a `JOIN` would duplicate its row and
     * corrupt both the total and the window.
     */
    private songConditions(query: SongQuery): SQL | undefined {
        const conditions: (SQL | undefined)[] = [songSearchCondition(query.search)]

        const presence = query.filter.presence ?? SongPresence.any
        if (presence == SongPresence.present) conditions.push(eq(songsTable.present, true))
        if (presence == SongPresence.missing) conditions.push(eq(songsTable.present, false))

        const artistIds = nonEmpty(query.filter.artistIds)
        if (artistIds) {
            conditions.push(
                exists(
                    this.database.db
                        .select({ value: songArtistsTable.songId })
                        .from(songArtistsTable)
                        .where(
                            and(
                                eq(songArtistsTable.songId, songsTable.id),
                                inArray(songArtistsTable.artistId, artistIds),
                            ),
                        ),
                ),
            )
        }

        const genreIds = nonEmpty(query.filter.genreIds)
        if (genreIds) {
            conditions.push(
                exists(
                    this.database.db
                        .select({ value: songGenresTable.songId })
                        .from(songGenresTable)
                        .where(
                            and(
                                eq(songGenresTable.songId, songsTable.id),
                                inArray(songGenresTable.genreId, genreIds),
                            ),
                        ),
                ),
            )
        }

        const albumIds = nonEmpty(query.filter.albumIds)
        if (albumIds) conditions.push(inArray(songsTable.albumId, albumIds))

        // Entity IDs still address the filter, but membership follows the song's
        // own tag, including album-less songs and older rows with album drift.
        const recordLabelIds = nonEmpty(query.filter.recordLabelIds)
        if (recordLabelIds) {
            conditions.push(
                inArray(
                    songsTable.recordLabelText,
                    this.database.db
                        .select({ name: recordLabelsTable.name })
                        .from(recordLabelsTable)
                        .where(inArray(recordLabelsTable.id, recordLabelIds)),
                ),
            )
        }

        return and(...conditions.filter((condition): condition is SQL => condition != null))
    }

    /**
     * The `ORDER BY`, always terminated by `songs.id`.
     *
     * That tiebreaker is load-bearing, not cosmetic: windows are separate `OFFSET`
     * queries, and rows with equal sort values have no guaranteed order between
     * them, so without it scrolling can show one song twice and skip another.
     *
     * It takes the *same* direction as the sort column so the pair matches an index
     * that SQLite can walk in one direction — `title DESC, id ASC` is not the reverse
     * of any single index, and would cost a temp B-tree on every window.
     */
    private songOrdering(sort: SongQuery['sort'], discGroups: SongDiscGroup[]): SQL[] {
        const direction = sort.direction == 'desc' ? desc : asc
        // Only a grouped album window orders by disc. Mixed NULL and disc-one tags
        // on a single disc must not split an otherwise continuous track order.
        const order = [direction(sortColumns[sort.field]), direction(songsTable.id)]
        if (discGroups.length > 0) order.unshift(direction(songsTable.discNumber))
        return order
    }

    /**
     * The artist credit for each song, as ordered segments.
     *
     * Ingest never splits a raw name (MAE-97 owns that), so in practice this returns
     * exactly one segment per song, whose `creditedAs` is `artistText` verbatim —
     * which is what lets the UI print `Burial & Four Tet` unchanged.
     *
     * The multi-segment branch is therefore dead code today, and it does not satisfy
     * the contract this method claims: see the comment on it before enabling splits.
     */
    private artistCredits(songIds: string[]): Map<string, ArtistCreditSegment[]> {
        const credits = new Map<string, ArtistCreditSegment[]>()
        if (songIds.length == 0) return credits

        const rows = this.database.db
            .select({
                songId: songArtistsTable.songId,
                artistId: artistsTable.id,
                name: artistsTable.name,
                artistText: songsTable.artistText,
            })
            .from(songArtistsTable)
            .innerJoin(artistsTable, eq(songArtistsTable.artistId, artistsTable.id))
            .innerJoin(songsTable, eq(songArtistsTable.songId, songsTable.id))
            .where(inArray(songArtistsTable.songId, songIds))
            .orderBy(asc(songArtistsTable.songId), asc(songArtistsTable.position))
            .all()

        const bySong = new Map<string, typeof rows>()
        for (const row of rows) {
            const existing = bySong.get(row.songId)
            if (existing) existing.push(row)
            else bySong.set(row.songId, [row])
        }

        for (const [songId, artists] of bySong) {
            const single = artists.length == 1 ? artists[0] : undefined
            credits.set(
                songId,
                single
                    ? [
                          {
                              artistId: single.artistId,
                              creditedAs: single.artistText ?? single.name,
                              joinPhrase: '',
                          },
                      ]
                    : // UNREACHABLE TODAY, AND WRONG WHEN IT IS NOT — read before MAE-97.
                      //
                      // `resolveArtists` never splits, so a song always has exactly one
                      // `song_artists` row and the branch above answers every case. When
                      // MAE-97 turns splitting on, this one starts running and starts
                      // lying: the join phrases are *fabricated*. MAE-118 requires the
                      // segments to reconstruct `artistText` exactly, and `Burial & Four
                      // Tet` reconstructed from these reads `Burial, Four Tet`.
                      //
                      // The phrases have to come from the tag, which means storing them
                      // when the split is confirmed — the DTO does not change, only
                      // where `joinPhrase` is read from. Do not paper over it here by
                      // guessing a separator.
                      artists.map((artist, position) => ({
                          artistId: artist.artistId,
                          creditedAs: artist.name,
                          joinPhrase: position < artists.length - 1 ? ', ' : '',
                      })),
            )
        }

        return credits
    }

    private genres(songIds: string[]): Map<string, CatalogEntityRef[]> {
        const genres = new Map<string, CatalogEntityRef[]>()
        if (songIds.length == 0) return genres

        const rows = this.database.db
            .select({ songId: songGenresTable.songId, id: genresTable.id, name: genresTable.name })
            .from(songGenresTable)
            .innerJoin(genresTable, eq(songGenresTable.genreId, genresTable.id))
            .where(inArray(songGenresTable.songId, songIds))
            .orderBy(asc(songGenresTable.songId), asc(genresTable.name))
            .all()

        for (const row of rows) {
            const existing = genres.get(row.songId)
            if (existing) existing.push({ id: row.id, name: row.name })
            else genres.set(row.songId, [{ id: row.id, name: row.name }])
        }

        return genres
    }

    // -----------------------------------------------------------------------
    // Albums — the grid and the detail header (MAE-119)
    // -----------------------------------------------------------------------

    queryAlbums({ query, window }: QueryAlbumsRequest): AlbumWindowResult {
        const where = this.albumConditions(query)
        const { offset } = normalizeWindow(window)

        const total =
            this.database.db.select({ value: count() }).from(albumsTable).where(where).get()?.value ?? 0

        if (offset >= total) return { rows: [], offset, total }

        const rows = this.albumWindowQuery({ query, window }).all()
        const albumIds = rows.map(row => row.id)
        const artistsByAlbum = this.albumArtists(albumIds)
        const songCountByAlbum = this.albumSongCounts(albumIds)
        const coversByAlbum = this.albumCovers(albumIds)

        return {
            rows: rows.map(row => ({
                id: row.id,
                title: row.title,
                coverUrl: coverArtUrl(coversByAlbum.get(row.id) ?? null),
                albumArtistText: row.artistText,
                albumArtists: artistsByAlbum.get(row.id) ?? [],
                year: row.year,
                recordLabelId: row.recordLabelId,
                recordLabelText: row.recordLabelText,
                songCount: songCountByAlbum.get(row.id) ?? 0,
            })),
            offset,
            total,
        }
    }

    /** The album window's SQL, for the scale check's `EXPLAIN QUERY PLAN`. See {@link songWindowSql}. */
    albumWindowSql(request: QueryAlbumsRequest): { sql: string; params: unknown[] } {
        return this.albumWindowQuery(request).toSQL()
    }

    /**
     * One window of the grid. No join at all: every attribute this orders or filters by
     * lives on `albums`, including the two the write side denormalizes there so the
     * ordering can be index-backed rather than an aggregate over the whole table.
     */
    private albumWindowQuery({ query, window }: QueryAlbumsRequest) {
        const { offset, limit } = normalizeWindow(window)

        return this.database.db
            .select({
                id: albumsTable.id,
                title: albumsTable.title,
                artistText: albumsTable.artistText,
                year: albumsTable.year,
                recordLabelId: albumsTable.recordLabelId,
                recordLabelText: albumsTable.recordLabelText,
            })
            .from(albumsTable)
            .where(this.albumConditions(query))
            .orderBy(...albumOrdering(query.sort))
            .limit(limit)
            .offset(offset)
    }

    /** Choose artwork after the window, over index-backed album membership, per ADR 0005. */
    private albumCovers(albumIds: string[]): Map<string, string> {
        const covers = new Map<string, string>()
        if (albumIds.length == 0) return covers
        const rows = this.database.db
            .select({ albumId: songsTable.albumId, coverPath: songsTable.coverPath })
            .from(songsTable)
            .where(and(inArray(songsTable.albumId, [...new Set(albumIds)]), isNotNull(songsTable.coverPath)))
            .groupBy(songsTable.albumId, songsTable.present, songsTable.coverPath)
            .orderBy(desc(songsTable.present), desc(count()), asc(songsTable.coverPath))
            .all()
        for (const row of rows) {
            if (row.albumId != null && row.coverPath != null && !covers.has(row.albumId))
                covers.set(row.albumId, row.coverPath)
        }
        return covers
    }

    /**
     * How many songs each album in the window has, missing ones included.
     *
     * A live `COUNT`, and affordable precisely because it runs *after* the window —
     * one grouped seek per tile on screen over `songs_album_id_idx`, not one per album
     * in the library. That is the whole difference between this and the
     * `ORDER BY (SELECT COUNT(*) …)` ADR 0005 rejected: an ordering has to evaluate the
     * aggregate for every candidate row before it knows which ones the window holds.
     *
     * An album with no songs is absent from the result rather than present as zero;
     * the caller defaults it.
     */
    private albumSongCounts(albumIds: string[]): Map<string, number> {
        if (albumIds.length == 0) return new Map()

        return new Map(
            this.database.db
                .select({ albumId: songsTable.albumId, value: count() })
                .from(songsTable)
                .where(inArray(songsTable.albumId, albumIds))
                .groupBy(songsTable.albumId)
                .all()
                .flatMap(row => (row.albumId == null ? [] : [[row.albumId, row.value] as const])),
        )
    }

    /**
     * Filter + search as one `WHERE`, on the same `EXISTS`-not-`JOIN` rule as
     * {@link songConditions}: an album credited to two of the selected artists must
     * still count once, and a join would duplicate its row and corrupt the total.
     */
    private albumConditions(query: AlbumQuery): SQL | undefined {
        const conditions: (SQL | undefined)[] = [albumSearchCondition(query.search)]

        const albumArtistIds = nonEmpty(query.filter.albumArtistIds)
        if (albumArtistIds) {
            conditions.push(
                exists(
                    this.database.db
                        .select({ value: albumArtistsTable.albumId })
                        .from(albumArtistsTable)
                        .where(
                            and(
                                eq(albumArtistsTable.albumId, albumsTable.id),
                                inArray(albumArtistsTable.artistId, albumArtistIds),
                            ),
                        ),
                ),
            )
        }

        if (query.appearanceArtistId) {
            const artistId = query.appearanceArtistId
            conditions.push(
                exists(
                    this.database.db
                        .select({ value: songArtistsTable.songId })
                        .from(songArtistsTable)
                        .innerJoin(songsTable, eq(songArtistsTable.songId, songsTable.id))
                        .where(
                            and(
                                eq(songsTable.albumId, albumsTable.id),
                                eq(songArtistsTable.artistId, artistId),
                            ),
                        ),
                ),
                not(
                    exists(
                        this.database.db
                            .select({ value: albumArtistsTable.albumId })
                            .from(albumArtistsTable)
                            .where(
                                and(
                                    eq(albumArtistsTable.albumId, albumsTable.id),
                                    eq(albumArtistsTable.artistId, artistId),
                                ),
                            ),
                    ),
                ),
            )
        }

        // An album reaches a genre only through its songs — genre is tagged per file,
        // and a compilation legitimately spans several.
        const genreIds = nonEmpty(query.filter.genreIds)
        if (genreIds) {
            conditions.push(
                exists(
                    this.database.db
                        .select({ value: songsTable.id })
                        .from(songsTable)
                        .innerJoin(songGenresTable, eq(songGenresTable.songId, songsTable.id))
                        .where(
                            and(
                                eq(songsTable.albumId, albumsTable.id),
                                inArray(songGenresTable.genreId, genreIds),
                            ),
                        ),
                ),
            )
        }

        const recordLabelIds = nonEmpty(query.filter.recordLabelIds)
        if (recordLabelIds) conditions.push(inArray(albumsTable.recordLabelId, recordLabelIds))

        return and(...conditions.filter((condition): condition is SQL => condition != null))
    }

    describeAlbumFilter(filter: AlbumFilter): AlbumFilterDescription {
        return {
            albumArtists: this.entityNames(artistsTable, artistsTable.name, filter.albumArtistIds),
            recordLabels: this.entityNames(recordLabelsTable, recordLabelsTable.name, filter.recordLabelIds),
            genres: this.entityNames(genresTable, genresTable.name, filter.genreIds),
        }
    }

    /**
     * One album's own attributes for the detail header.
     *
     * Its tracks are **not** here: they are an ordinary windowed `SongQuery` filtered
     * to this album, so a 200-track compilation costs the same as any other list.
     *
     * `null` for an id that resolves to nothing, which a stale link or a rescan that
     * re-keyed the album both produce. The page renders that as not-found rather than
     * as a failure — the request worked, the album is gone.
     */
    getAlbumDetail(albumId: string): AlbumDetailResult {
        const album = this.database.db
            .select({
                id: albumsTable.id,
                title: albumsTable.title,
                artistText: albumsTable.artistText,
                year: albumsTable.year,
                date: albumsTable.date,
                catalogNumber: albumsTable.catalogNumber,
                recordLabelId: albumsTable.recordLabelId,
                recordLabelText: albumsTable.recordLabelText,
            })
            .from(albumsTable)
            .where(eq(albumsTable.id, albumId))
            .get()

        if (!album) return null

        // One pass over this album's songs for both figures — the count is a live
        // aggregate now, and it was already going to walk `songs_album_id_idx` for the
        // duration.
        const totals = this.database.db
            .select({ songCount: count(), totalDuration: sum(songsTable.duration) })
            .from(songsTable)
            .where(eq(songsTable.albumId, albumId))
            .get()

        const discRows = this.discStats(eq(songsTable.albumId, albumId))
        const discCount = discRows.reduce(
            (total, row) => Math.max(total, row.discTotal ?? 1, row.discNumber ?? 1),
            1,
        )
        const trackTotal =
            discCount == 1
                ? discRows.reduce<number | null>(
                      (total, row) => (row.trackTotal == null ? total : Math.max(total ?? 0, row.trackTotal)),
                      null,
                  )
                : discRows.length == discCount &&
                    discRows.every((row, index) => row.discNumber == index + 1 && row.trackTotal != null)
                  ? discRows.reduce((total, row) => total + (row.trackTotal ?? 0), 0)
                  : null

        const genres = this.database.db
            .selectDistinct({ id: genresTable.id, name: genresTable.name })
            .from(songsTable)
            .innerJoin(songGenresTable, eq(songGenresTable.songId, songsTable.id))
            .innerJoin(genresTable, eq(songGenresTable.genreId, genresTable.id))
            .where(eq(songsTable.albumId, albumId))
            .orderBy(asc(genresTable.name))
            .all()

        return {
            id: album.id,
            title: album.title,
            coverUrl: coverArtUrl(this.albumCovers([albumId]).get(albumId) ?? null),
            albumArtistText: album.artistText,
            albumArtists: this.albumArtists([albumId]).get(albumId) ?? [],
            year: album.year,
            date: album.date,
            catalogNumber: album.catalogNumber,
            recordLabelId: album.recordLabelId,
            recordLabelText: album.recordLabelText,
            songCount: totals?.songCount ?? 0,
            trackTotal,
            // `sum` returns a string from SQLite's numeric affinity, and null when no
            // song on the album carries a duration at all.
            totalDuration: totals?.totalDuration == null ? null : Number(totals.totalDuration),
            genres,
        }
    }

    /**
     * The album artists for each album, in credited order.
     *
     * A plain list rather than {@link ArtistCreditSegment}s: an album artist is one tag
     * shared by a group of files, not a credit line the UI has to reproduce verbatim.
     * So there is no `joinPhrase` to fabricate here, and none of the caveat that hangs
     * over {@link artistCredits}.
     */
    private albumArtists(albumIds: string[]): Map<string, CatalogEntityRef[]> {
        const byAlbum = new Map<string, CatalogEntityRef[]>()
        if (albumIds.length == 0) return byAlbum

        const rows = this.database.db
            .select({ albumId: albumArtistsTable.albumId, id: artistsTable.id, name: artistsTable.name })
            .from(albumArtistsTable)
            .innerJoin(artistsTable, eq(albumArtistsTable.artistId, artistsTable.id))
            .where(inArray(albumArtistsTable.albumId, albumIds))
            .orderBy(asc(albumArtistsTable.albumId), asc(albumArtistsTable.position))
            .all()

        for (const row of rows) {
            const existing = byAlbum.get(row.albumId)
            if (existing) existing.push({ id: row.id, name: row.name })
            else byAlbum.set(row.albumId, [{ id: row.id, name: row.name }])
        }

        return byAlbum
    }

    private entityNames<TTable extends CatalogEntityTable>(
        table: TTable,
        nameColumn: TTable['id'] | AnySQLiteColumn,
        ids: string[] | undefined,
    ): CatalogEntityRef[] {
        const requested = nonEmpty(ids)
        if (!requested) return []

        const found = new Map(
            this.database.db
                .select({ id: table.id, name: nameColumn })
                .from(table)
                .where(inArray(table.id, requested))
                .all()
                .map(row => [row.id, String(row.name)] as const),
        )

        // Requested order, not storage order: the chips should stay where the user
        // (or the URL) put them, and an unresolvable id just disappears.
        return requested.flatMap(id => {
            const name = found.get(id)
            return name == null ? [] : [{ id, name }]
        })
    }
}

/** The catalog tables a filter chip can name: an id and a human-readable label. */
type CatalogEntityTable =
    typeof artistsTable | typeof genresTable | typeof recordLabelsTable | typeof albumsTable

// A malformed album can have a distinct disc number on every song. A window of N
// songs intersects at most N groups, including the group already in progress.
const discWindowMetadata = (groups: SongDiscGroup[], offset: number): SongWindowResult['metadata'] => {
    if (groups.length <= BROWSE_WINDOW_MAX_LIMIT) return { discGroups: groups }
    const next = groups.findIndex(group => group.startIndex > offset)
    const first = (next < 0 ? groups.length : next) - 1
    return {
        discGroups: groups.slice(first, first + BROWSE_WINDOW_MAX_LIMIT),
        discWindow: {
            offset: first,
            total: groups.length,
            revision: stableHash(groups.map(group => [group.discNumber, group.startIndex])),
        },
    }
}

const sortColumns: Record<SongSortField, AnySQLiteColumn> = {
    [SongSortField.title]: songsTable.title,
    [SongSortField.artist]: songsTable.artistText,
    [SongSortField.album]: songsTable.albumTitle,
    [SongSortField.genre]: songsTable.genreText,
    [SongSortField.bpm]: songsTable.bpm,
    [SongSortField.musicalKey]: songsTable.musicalKey,
    [SongSortField.duration]: songsTable.duration,
    [SongSortField.year]: songsTable.year,
    [SongSortField.recordLabel]: songsTable.recordLabelText,
    [SongSortField.dateAdded]: songsTable.addedAt,
    [SongSortField.trackNumber]: songsTable.trackNumber,
}

/** The albums grid's ordering, id tiebreaker included. Exported for the scale check. */
export const albumOrdering = (sort: AlbumQuery['sort']): SQL[] => {
    const direction = sort.direction == 'desc' ? desc : asc
    return [direction(albumSortColumns[sort.field]), direction(albumsTable.id)]
}

const albumSortColumns: Record<AlbumSortField, AnySQLiteColumn> = {
    [AlbumSortField.title]: albumsTable.title,
    [AlbumSortField.albumArtist]: albumsTable.artistText,
    [AlbumSortField.year]: albumsTable.year,
    [AlbumSortField.recordLabel]: albumsTable.recordLabelText,
    [AlbumSortField.dateAdded]: albumsTable.dateAdded,
}

/** Treat an omitted and an empty id list identically, so filters compare by value. */
const nonEmpty = (ids: string[] | undefined): string[] | undefined =>
    ids != null && ids.length > 0 ? ids : undefined

/**
 * Clamp a requested window. The limit ceiling is what keeps "the renderer holds only
 * what is on screen" true even if a caller asks for more, and negative offsets from
 * an over-scrolled viewport are pulled back to the top rather than rejected.
 */
const normalizeWindow = (window: BrowseWindow): BrowseWindow => ({
    offset: Math.max(0, Math.trunc(window.offset)),
    limit: Math.min(BROWSE_WINDOW_MAX_LIMIT, Math.max(0, Math.trunc(window.limit))),
})
