import {
    AlbumSortField,
    emptyAlbumQuery,
    emptySongQuery,
    SongPresence,
    SongSortField,
    type AlbumQuery,
    type AlbumSort,
    type SongQuery,
    type SongSort,
} from '@release-maestro/core'
import Database from 'better-sqlite3'
import { fromPartial } from '@total-typescript/shoehorn'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { existsSync } from 'fs'
import { join } from 'path'
import * as schema from '../../database/drizzle.schema'
import {
    albumArtistsTable,
    albumsTable,
    artistsTable,
    genresTable,
    recordLabelsTable,
    songArtistsTable,
    songGenresTable,
    songsTable,
} from '../../database/drizzle.schema'
import { LibraryBrowseRepository } from './library-browse.repository'

/**
 * The scale check.
 *
 * Rows go straight into SQLite — no scan, no metadata engine — because the only
 * thing under test is whether a browse query still holds up at library size. This
 * is the only test in the suite that can catch a missing index: every correctness
 * test passes just as happily against a full table scan.
 *
 * **Nothing here asserts a wall-clock time.** A budget measured on a developer's
 * machine says nothing about a shared CI runner, and a number loose enough to be
 * safe there is too loose to catch anything. What this asserts instead is the query
 * *plan*: a sort that falls back to `USE TEMP B-TREE FOR ORDER BY` is building an
 * ordering over every row in the table on every window, and that is a missing index
 * no matter how fast the machine happens to be. Deep-`OFFSET` cost is a known,
 * accepted property of the windowing model (ADR 0004) rather than something a test can
 * usefully police.
 *
 * The statement it explains is the repository's own window query, and rows are seeded
 * through Drizzle — both so a schema change breaks this loudly at compile time rather
 * than leaving it silently checking the wrong thing.
 */

const SONG_COUNT = 50_000
/** Deep enough that a table scan cannot fake it, and where a deep OFFSET actually hurts. */
const DEEP_OFFSET = 45_000

/**
 * Albums are seeded fewer than songs because that is the real ratio — a 50k-song
 * library is on the order of 5k records — and the plan assertion does not get sharper
 * with more rows, only slower.
 */
const ALBUM_COUNT = 20_000
const DEEP_ALBUM_OFFSET = 18_000

/**
 * Songs hung off those albums, because album *search* reaches through them: the track
 * artists and genres of an album's own songs are searchable, and that predicate is a
 * correlated subquery run per candidate album. Without songs in the table there would
 * be nothing to assert it against.
 *
 * Thinner than a real record deliberately — every row here is seed time, and a thin
 * table is the conservative direction for the assertion this supports: the more songs
 * an album has, the *more* attractive the index seek the plan is checked for becomes.
 */
const SONGS_PER_ALBUM = 2

const migrationsFolderCandidates = [
    join(process.cwd(), 'drizzle'),
    join(__dirname, '../../../../../../drizzle'),
]
const migrationsFolder = migrationsFolderCandidates.find(candidate =>
    existsSync(join(candidate, 'meta', '_journal.json')),
)
if (!migrationsFolder) {
    throw new Error(`Could not locate drizzle migrations from ${migrationsFolderCandidates.join(', ')}`)
}

const KEYS = ['1A', '4A', '8A', '9A', '11B', '12B']
const GENRES = ['UK Garage', 'Dubstep', 'Ambient', 'Techno', 'Jungle']
const LABELS = ['Hyperdub', 'Warp', 'Ninja Tune', 'Text', 'R&S']

const DAY_MS = 24 * 60 * 60 * 1_000
const ADDED_EPOCH_MS = Date.UTC(2024, 0, 1)

describe('LibraryBrowseRepository at library scale', () => {
    let sqlite: Database.Database
    let db: ReturnType<typeof drizzle<typeof schema>>
    let repository: LibraryBrowseRepository

    /**
     * The plan for the window query the repository actually runs.
     *
     * Taken from the repository through `songWindowSql`, not rebuilt here. A minimal
     * `select(id).from(songs).orderBy(…)` stand-in explains a different statement from
     * production's sixteen columns, album left-join and filter predicates — so a join
     * or a predicate that defeated the ordering index would explain clean and the
     * check would pass while the real query fell back to a temp B-tree.
     */
    const queryPlan = (query: SongQuery, offset = DEEP_OFFSET): string => {
        const { sql, params } = repository.songWindowSql({
            query,
            window: { offset, limit: 100 },
        })

        const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
        return rows.map(row => row.detail).join('\n')
    }

    beforeAll(() => {
        sqlite = new Database(':memory:')
        sqlite.pragma('foreign_keys = ON')
        db = drizzle(sqlite, { schema })
        migrate(db, { migrationsFolder })

        const rows: (typeof songsTable.$inferInsert)[] = Array.from({ length: SONG_COUNT }, (_row, index) => {
            const id = `song-${index.toString().padStart(6, '0')}`
            return {
                id,
                path: `/music/${id}.flac`,
                fileName: `${id}.flac`,
                size: 1_024,
                modifiedAt: new Date(1_750_000_000_000),
                createdAt: new Date(1_740_000_000_000 + index),
                addedAt: new Date(1_740_000_000_000 + index),
                fileFingerprint: `fingerprint-${index}`,
                lastSeenAt: new Date(1_750_000_000_000),
                present: true,
                // Shuffled against the id, so nothing sorts in insertion order by luck.
                title: `Track ${(index * 7919) % SONG_COUNT}`,
                artistText: `Artist ${index % 2_000}`,
                albumTitle: `Album ${index % 5_000}`,
                albumId: `genre-album-${Math.floor(index / 50)}`,
                discNumber: index < 50 ? (index % 2) + 1 : null,
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                genreText: GENRES[index % GENRES.length]!,
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                recordLabelText: LABELS[index % LABELS.length]!,
                year: 1990 + (index % 36),
                // A coarse BPM grid so plenty of rows tie and the id tiebreaker matters.
                bpm: 100 + (index % 60),
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                musicalKey: KEYS[index % KEYS.length]!,
                duration: 120 + (index % 300),
            } satisfies typeof songsTable.$inferInsert
        })

        db.transaction(tx => {
            tx.insert(recordLabelsTable)
                .values(
                    LABELS.map((name, index) => ({
                        id: `song-label-${index}`,
                        name,
                    })),
                )
                .run()
            for (let index = 0; index < 17; index++) {
                tx.insert(recordLabelsTable)
                    .values({ id: `genre-label-${index}`, name: `Record label ${index}` })
                    .run()
            }
            for (let index = 0; index < 1_000; index++) {
                tx.insert(albumsTable)
                    .values({
                        id: `genre-album-${index}`,
                        identityKey: `genre-album-${index}`,
                        title: `Album ${index}`,
                        recordLabelId: `genre-label-${index % 17}`,
                    })
                    .run()
                tx.insert(genresTable)
                    .values({ id: `genre-scale-${index}`, name: `Genre ${String(index).padStart(4, '0')}` })
                    .run()
                tx.insert(artistsTable)
                    .values({ id: `artist-scale-${index}`, name: `Artist ${index}` })
                    .run()
            }
        })

        // Chunked because SQLite caps bound parameters per statement, and 50k rows of
        // twenty columns is far past it.
        db.transaction(tx => {
            for (let start = 0; start < rows.length; start += 500) {
                tx.insert(songsTable)
                    .values(rows.slice(start, start + 500))
                    .run()
                tx.insert(songGenresTable)
                    .values(
                        rows.slice(start, start + 500).map((row, index) => ({
                            songId: row.id,
                            genreId: `genre-scale-${(start + index) % 1_000}`,
                        })),
                    )
                    .run()
                tx.insert(songArtistsTable)
                    .values(
                        rows.slice(start, start + 500).map((row, index) => ({
                            songId: row.id,
                            artistId: `artist-scale-${(start + index) % 997}`,
                            position: 0,
                        })),
                    )
                    .run()
            }
        })
        db.insert(albumArtistsTable)
            .values({ albumId: 'genre-album-1', artistId: 'artist-scale-1', position: 0 })
            .run()
        sqlite.exec('ANALYZE')

        repository = new LibraryBrowseRepository(fromPartial({ db }))
    })

    it.each(['asc', 'desc'] as const)('windows a large genre catalog by indexed name %s', direction => {
        const statement = repository.genreWindowSql({
            query: { search: '', sort: { field: 'name', direction } },
            window: { offset: 900, limit: 20 },
        })
        const plan = JSON.stringify(
            sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
        )
        expect(plan).toContain('genres_name_key')
        expect(plan).not.toMatch(/TEMP B-TREE/i)
        const result = repository.queryGenres({
            query: { search: '', sort: { field: 'name', direction } },
            window: { offset: 0, limit: 10_000 },
        })
        expect(result.rows).toHaveLength(500)
        expect(result.total).toBe(1_000)
        expect(
            result.rows.every(row => row.songCount === 50 && row.artistCount === 50 && row.albumCount === 50),
        ).toBe(true)
    })

    it.each(['asc', 'desc'] as const)('windows artists by indexed name %s', direction => {
        const statement = repository.artistWindowSql({
            query: { search: '', sort: { field: 'name', direction } },
            window: { offset: 900, limit: 20 },
        })
        const plan = JSON.stringify(
            sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
        )
        expect(plan).toContain('artists_name_key')
        expect(plan).not.toMatch(/TEMP B-TREE FOR ORDER BY/i)
        expect(
            repository.queryArtists({
                query: { search: '', sort: { field: 'name', direction } },
                window: { offset: 0, limit: 20 },
            }).total,
        ).toBe(1_000)
    })

    it('orders artist record labels through the name index', () => {
        const window = { offset: 0, limit: 20 }
        const statement = repository.artistRecordLabelWindowSql('artist-scale-1', window)
        const plan = JSON.stringify(
            sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
        )
        expect(plan).toContain('record_labels_name_key')
        expect(plan).toContain('LIST SUBQUERY')
        expect(plan).not.toMatch(/CORRELATED|TEMP B-TREE FOR ORDER BY/i)
        expect(repository.queryArtistRecordLabels('artist-scale-1', window).rows).toEqual([
            { id: 'genre-label-1', name: 'Record label 1' },
        ])
    })

    it('deduplicates references in SQLite for a prolific artist', () => {
        for (const [index, statement] of repository.artistExternalRefSql('artist-scale-1').entries()) {
            const plan = (
                sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params) as {
                    detail: string
                }[]
            )
                .map(row => row.detail)
                .join('\n')
            expect(plan).toContain(index === 0 ? 'song_artists_artist_id_idx' : 'album_artists_artist_id_idx')
            if (index === 1) expect(plan).toContain('songs_album_id_idx')
            expect(plan).not.toMatch(/SCAN songs\b/i)
        }

        sqlite.exec('SAVEPOINT prolific_artist')
        try {
            db.update(songArtistsTable).set({ artistId: 'artist-scale-1' }).run()
            db.update(songsTable)
                .set({ externalRefs: { MUSICBRAINZ_ARTIST_ID: ['one-id'] } })
                .run()
            expect(repository.getArtistDetail('artist-scale-1')?.externalRefs).toEqual({
                MUSICBRAINZ_ARTIST_ID: ['one-id'],
            })
        } finally {
            sqlite.exec('ROLLBACK TO prolific_artist; RELEASE prolific_artist')
        }
    })

    it.each(['asc', 'desc'] as const)('windows record labels by indexed name %s', direction => {
        const request = {
            query: { search: '', sort: { field: 'name' as const, direction } },
            window: { offset: 3, limit: 5 },
        }
        const statement = repository.recordLabelWindowSql(request)
        const plan = JSON.stringify(
            sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
        )
        expect(plan).toContain('record_labels_name_key')
        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(repository.queryRecordLabels(request)).toMatchObject({ offset: 3, total: 22 })
    })

    it('orders record label artists through the name index', () => {
        const request = { recordLabelId: 'genre-label-1', window: { offset: 0, limit: 20 } }
        const statement = repository.recordLabelArtistWindowSql(request)
        const plan = JSON.stringify(
            sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
        )
        expect(plan).toContain('artists_name_key')
        expect(plan).toContain('LIST SUBQUERY')
        expect(plan).not.toMatch(/CORRELATED|TEMP B-TREE FOR ORDER BY/i)
        const result = repository.queryRecordLabelArtists(request)
        expect(result.rows.length).toBeGreaterThan(0)
        expect(result.rows.length).toBe(Math.min(result.total, 20))
    })

    it.each(['artists', 'recordLabels'] as const)(
        'builds %s membership once while keeping name ordering indexed',
        kind => {
            const request = {
                query: { genreId: 'genre-scale-0', kind },
                window: { offset: 0, limit: 20 },
            }
            const statement = repository.genreRelatedWindowSql(request)
            const plan = JSON.stringify(
                sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params),
            )
            expect(plan).toContain(kind === 'artists' ? 'artists_name_key' : 'record_labels_name_key')
            expect(plan).toContain('song_genres_genre_id_idx')
            expect(plan).toContain('LIST SUBQUERY')
            expect(plan).not.toMatch(/CORRELATED|TEMP B-TREE FOR ORDER BY/i)
            const result = repository.queryGenreRelated(request)
            expect(result.total).toBe(kind === 'artists' ? 50 : 1)
            expect(result.rows).toHaveLength(kind === 'artists' ? 20 : 1)
        },
    )

    afterAll(() => sqlite.close())

    const sorts: SongSort[] = Object.values(SongSortField).flatMap(field => [
        { field, direction: 'asc' as const },
        { field, direction: 'desc' as const },
    ])

    it.each(sorts)('sorts by $field $direction from an index, not a temp B-tree', sort => {
        const plan = queryPlan({ ...emptySongQuery(), sort })

        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(plan).toMatch(/USING (COVERING )?INDEX songs_/)
    })

    it.each(['genre-album-0', 'genre-album-1'])('uses indexed track order for %s', albumId => {
        const plan = queryPlan({
            ...emptySongQuery(),
            filter: { albumIds: [albumId] },
            sort: { field: SongSortField.trackNumber, direction: 'asc' },
        })
        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(plan).toMatch(/USING (COVERING )?INDEX songs_album_/)
    })

    it('still sorts from an index when a filter narrows the window', () => {
        // The predicate is what a chip click sends, and it rides on the same statement
        // as the ordering. An `EXISTS` subquery that SQLite chose to drive the outer
        // query from would cost the ordering its index and the sort a temp B-tree.
        const plan = queryPlan({
            ...emptySongQuery(),
            filter: { ...emptySongQuery().filter, presence: SongPresence.present },
            sort: { field: SongSortField.title, direction: 'asc' },
        })

        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(plan).toMatch(/USING (COVERING )?INDEX songs_/)
    })

    it.each(sorts)('keeps indexed $field $direction ordering with a populated record-label filter', sort => {
        const query: SongQuery = {
            ...emptySongQuery(),
            filter: { recordLabelIds: ['song-label-1', 'song-label-2'] },
            sort,
        }
        const total = (SONG_COUNT * 2) / LABELS.length
        const window = { offset: total - 200, limit: 100 }
        const plan = queryPlan(query, window.offset)
        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(plan).toMatch(/USING (COVERING )?INDEX songs_/)
        const result = repository.querySongs({ query, window })
        expect(result.total).toBe(total)
        expect(result.rows).toHaveLength(window.limit)
        expect(
            result.rows.every(
                row => row.recordLabelId != null && query.filter.recordLabelIds?.includes(row.recordLabelId),
            ),
        ).toBe(true)
    })

    it.each(sorts)('serves a full deep window sorted by $field $direction', sort => {
        const query: SongQuery = { ...emptySongQuery(), sort }

        const result = repository.querySongs({ query, window: { offset: DEEP_OFFSET, limit: 100 } })

        expect(result.total).toBe(SONG_COUNT)
        expect(result.rows).toHaveLength(100)
    })

    it('keeps consecutive deep windows disjoint when sort values tie', () => {
        // BPM has ~830 rows per value at this size, so the whole window sits inside
        // one tie group — exactly where an unstable ordering loses and repeats rows.
        const query: SongQuery = { ...emptySongQuery(), sort: { field: SongSortField.bpm, direction: 'asc' } }

        const first = repository.querySongs({ query, window: { offset: DEEP_OFFSET, limit: 100 } })
        const second = repository.querySongs({ query, window: { offset: DEEP_OFFSET + 100, limit: 100 } })

        const ids = [...first.rows, ...second.rows].map(row => row.id)
        expect(new Set(ids).size).toBe(200)
    })

    it('serves a searched window without loading the matches into memory', () => {
        // Search is `LIKE '%…%'` and cannot use an index by design (ADR 0004). What is
        // worth asserting is that it is still *windowed*: the total counts every match
        // while only the window's rows are materialised.
        const query: SongQuery = { ...emptySongQuery(), search: 'Track 4999' }

        const result = repository.querySongs({ query, window: { offset: 0, limit: 50 } })

        expect(result.total).toBeGreaterThan(0)
        expect(result.rows.length).toBeLessThanOrEqual(50)
        expect(result.rows.length).toBeLessThanOrEqual(result.total)
    })
})

/**
 * The same check for the albums grid (MAE-119).
 *
 * Two of its sorts are the reason this exists. `recordLabel` and `dateAdded` read
 * naturally as a join and an aggregate, and both are denormalized onto `albums`
 * precisely so the ordering can come from an index — an assertion no correctness test
 * can make, because aggregating live returns identical rows.
 */
describe('LibraryBrowseRepository albums at library scale', () => {
    let sqlite: Database.Database
    let db: ReturnType<typeof drizzle<typeof schema>>
    let repository: LibraryBrowseRepository

    const queryPlan = (query: AlbumQuery): string => {
        const { sql, params } = repository.albumWindowSql({
            query,
            window: { offset: DEEP_ALBUM_OFFSET, limit: 100 },
        })

        const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
        return rows.map(row => row.detail).join('\n')
    }

    beforeAll(() => {
        sqlite = new Database(':memory:')
        sqlite.pragma('foreign_keys = ON')
        db = drizzle(sqlite, { schema })
        migrate(db, { migrationsFolder })

        const rows: (typeof albumsTable.$inferInsert)[] = Array.from(
            { length: ALBUM_COUNT },
            (_row, index) => {
                const id = `album-${index.toString().padStart(6, '0')}`
                return {
                    id,
                    identityKey: `identity-${index}`,
                    // Shuffled against the id, so nothing sorts in insertion order by luck.
                    title: `Album ${(index * 7919) % ALBUM_COUNT}`,
                    artistText: `Artist ${index % 2_000}`,
                    year: 1990 + (index % 36),
                    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                    recordLabelText: LABELS[index % LABELS.length]!,
                    // Shuffled like the title, and coarse enough that the deep window
                    // lands inside a run of albums added on the same day — plenty of
                    // ties, so the id tiebreaker matters.
                    dateAdded: new Date(ADDED_EPOCH_MS + ((index * 7919) % 400) * DAY_MS),
                } satisfies typeof albumsTable.$inferInsert
            },
        )

        db.transaction(tx => {
            for (let start = 0; start < rows.length; start += 500) {
                tx.insert(albumsTable)
                    .values(rows.slice(start, start + 500))
                    .run()
            }
        })

        const songs: (typeof songsTable.$inferInsert)[] = Array.from(
            { length: ALBUM_COUNT * SONGS_PER_ALBUM },
            (_song, index) => {
                const id = `album-song-${index.toString().padStart(6, '0')}`
                const albumIndex = Math.floor(index / SONGS_PER_ALBUM)
                return {
                    id,
                    path: `/music/${id}.flac`,
                    fileName: `${id}.flac`,
                    size: 1_024,
                    modifiedAt: new Date(1_750_000_000_000),
                    lastSeenAt: new Date(1_750_000_000_000),
                    fileFingerprint: `fingerprint-${id}`,
                    present: true,
                    title: `Track ${index % SONGS_PER_ALBUM}`,
                    albumId: `album-${albumIndex.toString().padStart(6, '0')}`,
                    // The track artist differs from the album's own credit, which is the
                    // case the search reaches for — a compilation nobody is credited on.
                    artistText: `Track Artist ${index % 2_000}`,
                    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                    genreText: GENRES[index % GENRES.length]!,
                } satisfies typeof songsTable.$inferInsert
            },
        )

        db.transaction(tx => {
            for (let start = 0; start < songs.length; start += 500) {
                tx.insert(songsTable)
                    .values(songs.slice(start, start + 500))
                    .run()
            }
        })
        sqlite.exec('ANALYZE')

        repository = new LibraryBrowseRepository(fromPartial({ db }))
    })

    afterAll(() => sqlite.close())

    const albumSorts: AlbumSort[] = Object.values(AlbumSortField).flatMap(field => [
        { field, direction: 'asc' as const },
        { field, direction: 'desc' as const },
    ])

    it.each(albumSorts)('sorts by $field $direction from an index, not a temp B-tree', sort => {
        const plan = queryPlan({ ...emptyAlbumQuery(), sort })

        expect(plan).not.toMatch(/TEMP B-TREE/i)
        expect(plan).toMatch(/USING (COVERING )?INDEX albums_/)
    })

    it.each(albumSorts)('serves a full deep window sorted by $field $direction', sort => {
        const result = repository.queryAlbums({
            query: { ...emptyAlbumQuery(), sort },
            window: { offset: DEEP_ALBUM_OFFSET, limit: 100 },
        })

        expect(result.total).toBe(ALBUM_COUNT)
        expect(result.rows).toHaveLength(100)
    })

    it('reaches the album’s songs through an index, not a scan per album', () => {
        // Album search reaches through `songs` for the track artists and genres of an
        // album's own songs, as a correlated subquery evaluated per candidate album.
        // Seeking `songs_album_id_idx` is the whole reason that is affordable — a scan
        // of `songs` per album would be albums × songs row visits, and every
        // correctness test passes just as happily against it.
        const plan = queryPlan({ ...emptyAlbumQuery(), search: 'Track Artist 42' })

        // Either album_id-leading index will do; which one SQLite picks is its business
        // and it has changed with the seed. What is being asserted is the seek.
        expect(plan).toMatch(/SEARCH songs USING (COVERING )?INDEX songs_album_\w+ \(album_id=\?\)/)
        expect(plan).not.toMatch(/SCAN songs/)
        // The outer scan of `albums` is the accepted `LIKE '%…%'` cost (ADR 0004); what
        // must not join it is the ordering falling back to a sort of every match.
        expect(plan).not.toMatch(/TEMP B-TREE/i)
    })

    it('serves a searched album window without loading the matches into memory', () => {
        const query: AlbumQuery = { ...emptyAlbumQuery(), search: 'Track Artist 42' }

        const result = repository.queryAlbums({ query, window: { offset: 0, limit: 50 } })

        expect(result.total).toBeGreaterThan(50)
        expect(result.rows).toHaveLength(50)
    })

    it('keeps consecutive deep windows disjoint when sort values tie', () => {
        // Date added has ~50 albums per value at this size and the window holds 100, so
        // it necessarily spans tie groups — where an unstable ordering repeats rows.
        const query: AlbumQuery = {
            ...emptyAlbumQuery(),
            sort: { field: AlbumSortField.dateAdded, direction: 'asc' },
        }

        const first = repository.queryAlbums({ query, window: { offset: DEEP_ALBUM_OFFSET, limit: 100 } })
        const second = repository.queryAlbums({
            query,
            window: { offset: DEEP_ALBUM_OFFSET + 100, limit: 100 },
        })

        const ids = [...first.rows, ...second.rows].map(row => row.id)
        expect(new Set(ids).size).toBe(200)
    })
})
