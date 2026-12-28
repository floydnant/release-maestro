import { DEFAULT_FEED_SNOOZE_HOURS, FeedItemWithPurchases } from '@release-maestro/core'
// eslint-disable-next-line @nx/enforce-module-boundaries -- Shared synthetic fixtures live in fixtures/, per docs/testing.md.
import {
    adamFan,
    mayaFan,
    riverFan,
    fansBoughtMusicFeedItem,
    newReleaseEmail,
} from '../../../../../../fixtures/feed.fixture'
import {
    feedItemHistoryEntriesTable,
    feedItemsTable,
    feedReleaseUrlsTable,
} from '../../database/drizzle.schema'
import { createMigratedTestDatabase } from '../../../test/fixtures/database.fixture'
import { bandcampFeedItem } from '../../../test/fixtures/feed.fixture'
import { BandcampRequestJournal } from '../bandcamp/bandcamp-request-journal'
import { BandcampRequestGate } from '../bandcamp/bandcamp-request-gate'
import { FeedBackendRepository } from './feed.backend.repository'

const viewOf = (item: FeedItemWithPurchases, isSnoozed = false) => ({
    id: item.id,
    emailId: item.source.messageId,
    isSnoozed,
})

const purchaseBy = (name: string, imageUrl: string | null, eventDate: Date): FeedItemWithPurchases => ({
    ...fansBoughtMusicFeedItem,
    id: crypto.randomUUID(),
    eventDate,
    purchases: [
        {
            tralbumUrl: fansBoughtMusicFeedItem.data.tralbumUrl,
            title: null,
            fans: [{ ...mayaFan, name, imageUrl }],
        },
    ],
})

describe('FeedBackendRepository album purchases', () => {
    it.each([
        [1, 3, 2],
        [3, 1, 2],
        [1, 2, 3],
    ])('keeps the newest available photo in mail order %i, %i, %i', async (...days) => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const items = days.map(day =>
                purchaseBy(
                    `Name ${day}`,
                    day === 3 ? null : `https://example.com/${day}.jpg`,
                    new Date(Date.UTC(2026, 9, day)),
                ),
            )
            await repository.ingestFeedItems(items)
            const [album] = await repository.getFeedItems([items[0]!.id])
            expect(album?.purchases[0]?.fans).toEqual([
                { ...mayaFan, name: 'Name 3', imageUrl: 'https://example.com/2.jpg' },
            ])
        } finally {
            database.sqlite.close()
        }
    })

    it.each([false, true])(
        'keeps an album and its history when a reimport falls back to its track URL: snoozed=%s',
        async isSnoozed => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const trackUrl = 'https://test.bandcamp.com/track/first-track'
                const album: FeedItemWithPurchases = {
                    ...fansBoughtMusicFeedItem,
                    purchases: [{ tralbumUrl: trackUrl, title: null, fans: [mayaFan] }],
                }
                await repository.ingestFeedItems([album])
                await repository.markFeedItemViewed(viewOf(album, isSnoozed))
                const original = database.db.select().from(feedItemsTable).all()[0]
                // Start a new repository, so identity comes from persisted release URLs, not a run's memo.
                const next = new FeedBackendRepository(database.client)
                const fallback: FeedItemWithPurchases = {
                    ...album,
                    id: 'fallback-track',
                    dedupeIdentifier: trackUrl,
                    data: { tralbumUrl: trackUrl, tralbumType: 'track' },
                    purchases: [{ tralbumUrl: trackUrl, title: null, fans: [riverFan] }],
                }
                await next.ingestFeedItems([fallback, { ...fallback, id: 'another-fallback' }])
                const rows = database.db.select().from(feedItemsTable).all()
                expect(rows).toHaveLength(1)
                expect(rows[0]).toMatchObject({
                    id: album.id,
                    dedupeIdentifier: album.dedupeIdentifier,
                    lastViewedAt: original?.lastViewedAt,
                    isSnoozed,
                    data: { tralbumUrl: album.data.tralbumUrl, tralbumType: 'album' },
                })
                // Purchases live in their own tables and reach the album through the track's URL.
                expect(rows[0]?.data).not.toHaveProperty('purchases')
                expect((await next.getFeedItems([album.id]))[0]?.purchases).toEqual([
                    { tralbumUrl: trackUrl, title: null, fans: [mayaFan, riverFan] },
                ])
                expect(database.db.select().from(feedItemHistoryEntriesTable).all()).toMatchObject([
                    { feedItemId: album.id },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each(['announcement first', 'purchase first'])(
        'keeps one album with its fans across release and purchase notifications: %s',
        async order => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const purchase = fansBoughtMusicFeedItem
                const announcement: FeedItemWithPurchases = {
                    ...purchase,
                    id: 'album-announcement',
                    source: {
                        ...newReleaseEmail,
                        type: 'EMAIL.BANDCAMP_NEW_RELEASE',
                        releaseUrl: purchase.data.tralbumUrl,
                        releaseType: 'album',
                        links: [],
                    },
                    purchases: [],
                }
                const items =
                    order === 'announcement first' ? [announcement, purchase] : [purchase, announcement]
                for (const item of items) await repository.ingestFeedItems([item])
                const stored = await repository.listFeedItems({
                    index: 0,
                    count: 5,
                    snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                })
                expect(stored).toHaveLength(1)
                expect(stored[0]).toMatchObject({
                    id: items[0]?.id,
                    purchases: purchase.purchases,
                })
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each(['/', '#artwork'])(
        'retains a viewed announcement when its stored URL ends in %s',
        async suffix => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const url = 'https://test.bandcamp.com/album/release'
                const legacy = bandcampFeedItem('legacy', new Date())
                legacy.dedupeIdentifier = url + suffix
                legacy.data.tralbumUrl = url + suffix
                await repository.ingestFeedItems([legacy])
                await repository.markFeedItemViewed(viewOf(legacy))
                await repository.ingestFeedItems([
                    {
                        ...legacy,
                        id: 'reimport',
                        dedupeIdentifier: url,
                        data: { ...legacy.data, tralbumUrl: url },
                    },
                ])

                const stored = database.db.select().from(feedItemsTable).all()
                expect(stored).toHaveLength(1)
                expect(stored[0]).toMatchObject({ id: 'legacy', dedupeIdentifier: url })
                expect(stored[0]?.lastViewedAt).not.toBeNull()
                expect(database.db.select().from(feedItemHistoryEntriesTable).all()).toEqual([
                    expect.objectContaining({ feedItemId: 'legacy' }),
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each([
        ['the next single', 'https://test.bandcamp.com/track/second-single'],
        ['the album', 'https://test.bandcamp.com/album/upcoming'],
    ])('makes a viewed single unviewed again when %s is announced', async (_name, releaseUrl) => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const albumUrl = 'https://test.bandcamp.com/album/upcoming'
            // Announced tracks are saved under their parent album.
            const announcement = (id: string, url: string, eventDate: Date): FeedItemWithPurchases => {
                const item = bandcampFeedItem(id, eventDate)
                if (item.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE')
                    throw new Error('Expected an announcement')
                return {
                    ...item,
                    dedupeIdentifier: albumUrl,
                    data: { tralbumUrl: albumUrl, tralbumType: 'album' },
                    source: { ...item.source, releaseUrl: url },
                }
            }
            const firstSingleUrl = 'https://test.bandcamp.com/track/first-single'
            const first = announcement('single', firstSingleUrl, new Date('2026-10-01'))
            const pass = new Set<string>()
            await repository.ingestFeedItems([first], pass)
            await repository.markFeedItemViewed(viewOf(first, true))

            // The import re-reads recent emails, so the same announcement arrives again.
            await repository.ingestFeedItems([announcement('reread', firstSingleUrl, new Date('2026-10-01'))])
            expect(database.db.select().from(feedItemsTable).all()).toMatchObject([
                { id: 'single', lastViewedAt: expect.any(Date), isSnoozed: true },
            ])

            expect(
                await repository.ingestFeedItems(
                    [announcement('next', releaseUrl, new Date('2026-10-15'))],
                    pass,
                ),
            ).toBe(1)
            // Leaving the old card in an open window must not dismiss the new email or snooze it.
            await repository.markFeedItemViewed(viewOf(first, true))
            expect(database.db.select().from(feedItemHistoryEntriesTable).all()).toHaveLength(1)
            expect(database.db.select().from(feedItemsTable).all()).toMatchObject([
                {
                    id: 'single',
                    lastViewedAt: null,
                    isSnoozed: false,
                    eventDate: new Date('2026-10-15'),
                    // It shows the announcement that brought it back.
                    source: { releaseUrl, dateReceived: expect.any(String) },
                },
            ])
        } finally {
            database.sqlite.close()
        }
    })

    it.each([
        ['new', 1],
        ['viewed', 1],
        ['unseen', 0],
    ] as const)(
        'counts the surviving release across batches when a single joins a %s album',
        async (state, expected) => {
            const database = createMigratedTestDatabase()
            try {
                const journal = new BandcampRequestJournal()
                const gate = new BandcampRequestGate()
                const repository = new FeedBackendRepository(database.client, resolve =>
                    journal.merged(resolve),
                )
                const pass = new Set<string>()
                const album = bandcampFeedItem('album', new Date('2026-10-01'))
                const single = bandcampFeedItem('single', new Date('2026-10-02'))
                const url = 'https://test.bandcamp.com/track/second'
                if (single.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected single')
                single.source.releaseUrl = single.dedupeIdentifier = url
                single.data = { tralbumType: 'track', tralbumUrl: url }
                single.ingestedAt = new Date(album.ingestedAt.getTime() + 10000)
                await repository.ingestFeedItems([album], state === 'new' ? pass : undefined)
                if (state === 'viewed') await repository.markFeedItemViewed(viewOf(album))
                const prior = journal.begin(crypto.randomUUID(), 'manual', jest.fn())
                prior.notification(
                    [url],
                    [],
                    () => undefined,
                    () => false,
                )
                await repository.ingestFeedItems([single], pass, (id, urls) => prior.committed(id, urls))
                journal.complete(prior)
                journal.hydrating(single.id, single.data.tralbumUrl)('failed')
                const before = await journal.view(gate.state, null)
                expect(before.data?.decisions).toMatchObject([{ itemId: single.id, hydration: 'failed' }])
                const purchase = {
                    ...fansBoughtMusicFeedItem,
                    data: album.data,
                    dedupeIdentifier: album.dedupeIdentifier,
                    purchases: [{ tralbumUrl: url, title: null, fans: [mayaFan] }],
                }
                expect(await repository.ingestFeedItems([purchase], pass)).toBe(expected)
                expect([...pass]).toEqual(expected ? [album.id] : [])
                const merged = await journal.view(gate.state, before.revision)
                expect(merged.data?.decisions).toMatchObject([{ itemId: album.id }])
                expect(merged.data?.decisions[0]?.hydration).toBeUndefined()
                journal.hydrating(album.id, album.data.tralbumUrl)('loaded')
                const later = await journal.view(gate.state, merged.revision)
                expect(later.data?.decisions).toMatchObject([
                    { importId: prior.importId, itemId: album.id, hydration: 'loaded' },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each(['purchase first', 'announcement first'])(
        'preserves views and snooze across a merge and a reread in either order (%s)',
        async order => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const singleUrl = 'https://test.bandcamp.com/track/second'
                const album = bandcampFeedItem('first', new Date('2026-10-15'))
                const single = bandcampFeedItem('single', new Date('2026-10-01'))
                if (single.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected single')
                single.source.releaseUrl = singleUrl
                single.dedupeIdentifier = singleUrl
                single.data = { tralbumType: 'track', tralbumUrl: singleUrl }
                await repository.ingestFeedItems([single, album])
                await repository.markFeedItemViewed(viewOf(single, true))
                await repository.markFeedItemViewed(viewOf(album))

                const purchase = {
                    ...fansBoughtMusicFeedItem,
                    purchases: [{ tralbumUrl: singleUrl, title: null, fans: [mayaFan] }],
                }
                const emails = order === 'purchase first' ? [purchase, album] : [album, purchase]
                expect(await repository.ingestFeedItems(emails)).toBe(0)
                expect(await new FeedBackendRepository(database.client).ingestFeedItems([album])).toBe(0)
                expect(database.db.select().from(feedItemsTable).all()).toMatchObject([
                    { id: single.id, isSnoozed: true, lastViewedAt: expect.any(Date), source: single.source },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it('keeps an unseen album announcement unviewed when it merges into its viewed single', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const albumUrl = fansBoughtMusicFeedItem.data.tralbumUrl
            const singleUrl = 'https://test.bandcamp.com/track/refused-at-import'
            const announcement = (id: string, url: string, type: 'album' | 'track', eventDate: Date) => {
                const item = bandcampFeedItem(id, eventDate)
                if (item.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE')
                    throw new Error('Expected an announcement')
                return {
                    ...item,
                    dedupeIdentifier: url,
                    data: { tralbumUrl: url, tralbumType: type },
                    source: { ...item.source, releaseUrl: url, subject: `Announced ${id}` },
                }
            }
            // The single's page was refused at import, so it kept its own URL and never met its album.
            const single = announcement('single', singleUrl, 'track', new Date('2026-10-01'))
            await repository.ingestFeedItems([
                single,
                announcement('album', albumUrl, 'album', new Date('2026-10-15')),
            ])
            await repository.markFeedItemViewed(viewOf(single))

            // A later purchase of the single links the two.
            await repository.ingestFeedItems([
                {
                    ...fansBoughtMusicFeedItem,
                    eventDate: new Date('2026-10-20'),
                    purchases: [{ tralbumUrl: singleUrl, title: null, fans: [mayaFan] }],
                },
            ])

            const stored = database.db.select().from(feedItemsTable).all()
            expect(stored).toMatchObject([
                {
                    id: 'single',
                    lastViewedAt: null,
                    eventDate: new Date('2026-10-15'),
                    data: { tralbumUrl: albumUrl, tralbumType: 'album' },
                    source: { subject: 'Announced album' },
                },
            ])
        } finally {
            database.sqlite.close()
        }
    })

    it.each([
        ['the older item stored another form', 'http://test.bandcamp.com/album/legacy/', undefined],
        ['the newer item stored another form', undefined, 'http://test.bandcamp.com/album/legacy/'],
    ])(
        'absorbs a legacy duplicate that owns no release URLs, with its history: %s',
        async (_name, olderForm, newerForm) => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const url = 'https://test.bandcamp.com/album/legacy'
                const legacy = (id: string, dedupeIdentifier: string, eventDate: Date) => {
                    const { purchases: _purchases, ...item } = bandcampFeedItem(id, eventDate)
                    return { ...item, dedupeIdentifier }
                }
                // The migration gave the normalized URL to the older item, whichever form it stored.
                database.db
                    .insert(feedItemsTable)
                    .values([
                        legacy('older', olderForm ?? url, new Date('2026-09-01')),
                        legacy('newer', newerForm ?? url, new Date('2026-09-02')),
                    ])
                    .run()
                database.db.insert(feedReleaseUrlsTable).values({ url, feedItemId: 'older' }).run()
                database.db
                    .insert(feedItemHistoryEntriesTable)
                    .values({ id: 'viewed-newer', ts: new Date('2026-09-02'), feedItemId: 'newer' })
                    .run()

                // A different batch can reach the migrated feed first.
                await repository.ingestFeedItems([bandcampFeedItem('unrelated', new Date('2026-09-02'))])
                const incoming = {
                    ...bandcampFeedItem('reimport', new Date('2026-09-03')),
                    dedupeIdentifier: url,
                }
                await repository.ingestFeedItems([incoming])
                await repository.ingestFeedItems([incoming])

                expect(database.db.select().from(feedItemsTable).all()).toMatchObject([
                    { id: 'older', dedupeIdentifier: url },
                    { id: 'unrelated' },
                ])
                expect(database.db.select().from(feedItemHistoryEntriesTable).all()).toMatchObject([
                    { id: 'viewed-newer', feedItemId: 'older' },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each(['single first', 'album first'])(
        'does not transfer a stale single view to a newer album when both are unviewed (%s)',
        async order => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const album = bandcampFeedItem('first', new Date('2026-10-15'))
                album.ingestedAt = new Date(order === 'single first' ? '2026-10-18' : '2026-10-16')
                const single = bandcampFeedItem('single', new Date('2026-10-01'))
                single.ingestedAt = new Date('2026-10-17')
                if (single.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected single')
                const url = 'https://test.bandcamp.com/track/single'
                single.source.releaseUrl = single.dedupeIdentifier = url
                single.data = { tralbumType: 'track', tralbumUrl: url }
                await repository.ingestFeedItems(order === 'single first' ? [single, album] : [album, single])
                await repository.ingestFeedItems([
                    {
                        ...fansBoughtMusicFeedItem,
                        purchases: [{ tralbumUrl: url, title: null, fans: [mayaFan] }],
                    },
                ])
                await repository.markFeedItemViewed(viewOf(single, true))
                expect(await repository.getFeedItems([album.id])).toMatchObject([
                    { source: album.source, lastViewedAt: null, isSnoozed: false },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it.each(['album', 'track'] as const)(
        'retains the custom %s redirect when a purchase supplies the displayed source',
        async kind => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const album = fansBoughtMusicFeedItem.data.tralbumUrl
                const custom = 'https://label.example/' + kind + '/alias'
                const target = kind === 'album' ? album : new URL('/track/second', album).href
                const announcement = bandcampFeedItem('alias', new Date('2026-09-01'))
                if (announcement.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE')
                    throw new Error('Expected announcement')
                announcement.source.originalReleaseUrl = custom
                announcement.source.releaseUrl = target
                announcement.data.tralbumUrl = announcement.dedupeIdentifier = album
                await repository.ingestFeedItems([fansBoughtMusicFeedItem, announcement])
                const restarted = new FeedBackendRepository(database.client)
                expect(await restarted.findStoredRelease(custom)).toEqual({
                    albumUrl: album,
                    bandcampUrl: target,
                })
            } finally {
                database.sqlite.close()
            }
        },
    )

    it('compares the original card date across successive merges through a purchase', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const single = (id: string, day: number, arrival: number) => {
                const item = bandcampFeedItem(id, new Date(Date.UTC(2026, 9, day)))
                if (item.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected single')
                item.ingestedAt = new Date(Date.UTC(2026, 9, arrival))
                item.source.releaseUrl = item.dedupeIdentifier = 'https://test.bandcamp.com/track/' + id
                item.data = { tralbumType: 'track', tralbumUrl: item.dedupeIdentifier }
                return item
            }
            const newer = single('newer', 2, 4)
            const older = single('older', 1, 6)
            const purchase = {
                ...fansBoughtMusicFeedItem,
                eventDate: new Date('2026-10-03'),
                ingestedAt: new Date('2026-10-05'),
            }
            await repository.ingestFeedItems([newer, purchase, older])
            for (const track of [older, newer]) {
                await repository.ingestFeedItems([
                    {
                        ...purchase,
                        purchases: [{ tralbumUrl: track.dedupeIdentifier, title: null, fans: [mayaFan] }],
                    },
                ])
            }
            await repository.markFeedItemViewed(viewOf(older, true))
            expect(await repository.getFeedItems([newer.id])).toMatchObject([
                { lastViewedAt: null, isSnoozed: false },
            ])
        } finally {
            database.sqlite.close()
        }
    })

    it.each(['same email', 'another email'])(
        'uses a redirect learned from %s when a single joins a viewed album',
        async email => {
            const database = createMigratedTestDatabase()
            try {
                const repository = new FeedBackendRepository(database.client)
                const album = bandcampFeedItem('first', new Date('2026-09-01'))
                await repository.ingestFeedItems([album])
                await repository.markFeedItemViewed(viewOf(album))
                const single = bandcampFeedItem('single', new Date('2026-09-02'))
                const custom = 'https://label.example/track/alias'
                const track = 'https://test.bandcamp.com/track/second'
                if (single.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE')
                    throw new Error('Expected announcement')
                single.source.releaseUrl = single.dedupeIdentifier = custom
                single.source.releaseType = 'track'
                single.data = { tralbumType: 'track', tralbumUrl: custom }
                await repository.ingestFeedItems([single])
                await repository.ingestFeedItems([
                    {
                        ...single,
                        data: album.data,
                        dedupeIdentifier: album.dedupeIdentifier,
                        source: {
                            ...single.source,
                            originalReleaseUrl: custom,
                            releaseUrl: track,
                            messageId: email === 'same email' ? single.source.messageId : 'another',
                        },
                    },
                ])
                expect(await repository.getFeedItems([album.id])).toMatchObject([
                    { source: { releaseUrl: track, messageId: single.source.messageId } },
                ])
            } finally {
                database.sqlite.close()
            }
        },
    )

    it('merges fans across notifications and reimports using their profile identity', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            await repository.ingestFeedItems([fansBoughtMusicFeedItem])
            const later: FeedItemWithPurchases = {
                ...fansBoughtMusicFeedItem,
                id: 'later-notification',
                purchases: [
                    {
                        tralbumUrl: fansBoughtMusicFeedItem.data.tralbumUrl,
                        title: 'First Release',
                        fans: [{ ...adamFan, imageUrl: null }, mayaFan],
                    },
                    {
                        tralbumUrl: 'https://test.bandcamp.com/track/first-track',
                        title: 'First track',
                        fans: [riverFan],
                    },
                ],
            }
            await repository.ingestFeedItems([later, later])

            const items = await repository.listFeedItems({
                index: 0,
                count: 5,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            })
            expect(items).toHaveLength(1)
            expect(items[0]?.id).toBe(fansBoughtMusicFeedItem.id)
            expect(items[0]?.purchases).toEqual([
                {
                    tralbumUrl: fansBoughtMusicFeedItem.data.tralbumUrl,
                    title: 'First Release',
                    fans: [adamFan, mayaFan],
                },
                {
                    tralbumUrl: 'https://test.bandcamp.com/track/first-track',
                    title: 'First track',
                    fans: [riverFan],
                },
            ])
        } finally {
            database.sqlite.close()
        }
    })

    it('collapses existing track entries into their album without discarding view history', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const albumUrl = fansBoughtMusicFeedItem.data.tralbumUrl
            const trackUrls = [
                'https://test.bandcamp.com/track/z-earlier',
                'https://test.bandcamp.com/track/a-later',
            ]
            const tracks: FeedItemWithPurchases[] = trackUrls.map((url, index) => ({
                ...bandcampFeedItem(`track-${index}`, new Date(Date.UTC(2026, 9, 1))),
                dedupeIdentifier: url.replace('https:', 'http:'),
                source: {
                    ...newReleaseEmail,
                    messageId: `track-${index}`,
                    type: 'EMAIL.BANDCAMP_NEW_RELEASE',
                    releaseUrl: url,
                    releaseType: 'track',
                    links: [],
                },
                data: { tralbumUrl: url, tralbumType: 'track' },
                purchases: [{ tralbumUrl: url, title: null, fans: [mayaFan] }],
            }))
            await repository.ingestFeedItems(tracks)
            await repository.markFeedItemViewed(viewOf(tracks[0]!, true))
            await repository.markFeedItemViewed(viewOf(tracks[1]!))
            const viewedAt = database.db.select().from(feedItemsTable).all()[0]?.lastViewedAt
            await repository.ingestFeedItems([
                {
                    ...fansBoughtMusicFeedItem,
                    purchases: trackUrls.map(tralbumUrl => ({ tralbumUrl, title: null, fans: [riverFan] })),
                },
            ])

            const stored = database.db.select().from(feedItemsTable).all()
            expect(stored).toHaveLength(1)
            expect(stored[0]).toMatchObject({
                id: 'track-0',
                dedupeIdentifier: albumUrl,
                isSnoozed: true,
                lastViewedAt: viewedAt,
            })
            const history = database.db.select().from(feedItemHistoryEntriesTable).all()
            expect(history).toHaveLength(2)
            expect(history.every(entry => entry.feedItemId === 'track-0')).toBe(true)

            // An open window still holds track-1. Its exclusion and snooze follow the retained ID.
            expect(await repository.getFeedItems(['track-1'])).toMatchObject([
                { id: 'track-1', data: { tralbumUrl: albumUrl } },
            ])
            expect(
                await repository.listFeedItems({
                    index: 0,
                    count: 5,
                    excludedIds: ['track-1'],
                    snoozeHours: 0,
                }),
            ).toEqual([])
            await repository.markFeedItemViewed(viewOf(tracks[1]!))
            expect(database.db.select().from(feedItemsTable).all()[0]?.isSnoozed).toBe(false)
        } finally {
            database.sqlite.close()
        }
    })
})

describe('FeedBackendRepository email import checkpoint', () => {
    it('never moves a checkpoint backwards', async () => {
        const repository = new FeedBackendRepository(createMigratedTestDatabase().client)
        const newest = new Date('2026-10-01T21:40:12')

        await repository.advanceEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp', newest)
        await repository.advanceEmailImportCheckpoint(
            'APPLE_MAIL',
            'Bandcamp',
            new Date('2026-09-01T00:00:00'),
        )

        await expect(repository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toEqual(newest)
    })
})

describe('FeedBackendRepository exclusions', () => {
    it('supports exclusion lists beyond SQLite statement-variable limits', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            await repository.ingestFeedItems([
                bandcampFeedItem('excluded', new Date('2026-10-02')),
                bandcampFeedItem('remaining', new Date('2026-10-01')),
            ])
            const excludedIds = Array.from({ length: 40000 }, (_, index) => `excluded-${index}`)
            excludedIds.push('excluded')
            expect(
                (
                    await repository.listFeedItems({
                        index: 0,
                        count: 5,
                        excludedIds,
                        snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                    })
                ).map(item => item.id),
            ).toEqual(['remaining'])
        } finally {
            database.sqlite.close()
        }
    })
})

describe('FeedBackendRepository snooze', () => {
    afterEach(() => jest.restoreAllMocks())

    it('returns a snoozed release once the configured hours have passed since its last view', async () => {
        const database = createMigratedTestDatabase()
        try {
            const repository = new FeedBackendRepository(database.client)
            const snoozed = bandcampFeedItem('snoozed', new Date('2026-10-02'))
            const viewed = bandcampFeedItem('viewed', new Date('2026-10-01'))
            await repository.ingestFeedItems([snoozed, viewed])
            await repository.markFeedItemViewed(viewOf(snoozed, true))
            await repository.markFeedItemViewed(viewOf(viewed))
            const viewedAt = Date.now()
            const idsAfterHours = async (hours: number) => {
                jest.spyOn(Date, 'now').mockReturnValue(viewedAt + hours * 60 * 60 * 1000)
                return (await repository.listFeedItems({ index: 0, count: 5, snoozeHours: 2 })).map(
                    item => item.id,
                )
            }

            expect(await idsAfterHours(1.9)).toEqual([])
            expect(await idsAfterHours(2.1)).toEqual(['snoozed'])
        } finally {
            database.sqlite.close()
        }
    })
})
