import { AppSettings, DEFAULT_FEED_SNOOZE_HOURS, FetchFailedException } from '@release-maestro/core'
import undici, { Response } from 'undici'
import { fromPartial } from '@total-typescript/shoehorn'
import { createMigratedTestDatabase } from '../../../test/fixtures/database.fixture'
import { bandcampFeedItem, scrapedRelease } from '../../../test/fixtures/feed.fixture'
import { InMemoryStore } from '../../utils/persistent-store.util'
import { BandcampApiBackendService } from '../bandcamp/bandcamp-api.backend.service'
import {
    BandcampApiFailedToFetchTralbumException,
    BandcampApiRedirectException,
} from '../bandcamp/bandcamp-api.exceptions'
import { EmailBackendRepository } from '../email/email.backend.repository'
import { SettingsBackendService } from '../settings.backend.service'
import { BandcampHttpClient } from '../bandcamp/bandcamp-http.client'
import { BandcampRequestGate } from '../bandcamp/bandcamp-request-gate'
import { BandcampRequestJournal } from '../bandcamp/bandcamp-request-journal'
import { requestContext } from '../bandcamp/import-measurements'
import { FeedBackendRepository } from './feed.backend.repository'
import { FeedBackendService } from './feed.backend.service'

describe('feed hydration playable-track filter', () => {
    let database: ReturnType<typeof createMigratedTestDatabase>
    let journal: BandcampRequestJournal
    let repository: FeedBackendRepository
    let settings: SettingsBackendService
    let service: FeedBackendService
    const scrape = jest.fn<
        ReturnType<BandcampApiBackendService['scrapeTralbumInfo']>,
        Parameters<BandcampApiBackendService['scrapeTralbumInfo']>
    >()

    beforeEach(() => {
        database = createMigratedTestDatabase()
        journal = new BandcampRequestJournal()
        repository = new FeedBackendRepository(database.client, resolve => journal.merged(resolve))
        settings = new SettingsBackendService(new InMemoryStore<AppSettings>())
        scrape.mockReset().mockResolvedValue(scrapedRelease([]))
        service = new FeedBackendService(
            fromPartial<EmailBackendRepository>({}),
            fromPartial<BandcampApiBackendService>({
                scrapeTralbumInfo: scrape,
                holdFeedPriority: () => () => {},
            }),
            repository,
            settings,
            journal,
        )
    })

    afterEach(() => {
        database.sqlite.close()
        jest.restoreAllMocks()
    })

    const seed = async (...ids: string[]) => {
        const items = ids.map((id, index) =>
            bandcampFeedItem(id, new Date(Date.UTC(2026, 9, 1, 0, 0, -index))),
        )
        await repository.ingestFeedItems(items)
        return items
    }

    it.each([{ urls: [] }, { urls: [null] }, { urls: ['', null] }])(
        'hides releases without stream URLs by default: %j',
        async ({ urls }) => {
            const items = await seed('hidden')
            scrape.mockResolvedValue(scrapedRelease(urls))
            await expect(service.hydrateFeed(items)).resolves.toEqual([])
            expect(
                (
                    await repository.listFeedItems({
                        index: 0,
                        count: 1,
                        snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                    })
                )[0]?.lastViewedAt,
            ).toBeNull()
        },
    )

    it('keeps a release with one playable track among unavailable tracks', async () => {
        await seed('mixed')
        scrape.mockResolvedValue(scrapedRelease([null, 'https://audio.example/preview.mp3', null]))
        expect((await service.loadFeed(0, 5)).map(item => item.id)).toEqual(['mixed'])
    })

    it('fills pages past hidden batches and does not skip releases after a view', async () => {
        await seed('hidden-1', 'hidden-2', 'first', 'hidden-3', 'second', 'third')
        scrape.mockImplementation(async url =>
            scrapedRelease(url.includes('hidden') ? [null] : ['https://audio.example/preview.mp3']),
        )
        const firstPage = await service.loadFeed(0, 2)
        expect(firstPage.map(item => item.id)).toEqual(['first', 'second'])
        await service.markFeedItemAsViewed({ id: 'first', emailId: '<first@example.com>', isSnoozed: false })
        const nextPage = await service.loadFeed(
            0,
            2,
            firstPage.map(item => item.id),
        )
        expect(nextPage.map(item => item.id)).toEqual(['third'])
    })

    it('returns an empty page when every candidate is hidden, without recording views', async () => {
        await seed('one', 'two', 'three')
        await expect(service.loadFeed(0, 2)).resolves.toEqual([])
        expect(
            await repository.listFeedItems({ index: 0, count: 5, snoozeHours: DEFAULT_FEED_SNOOZE_HOURS }),
        ).toHaveLength(3)
        expect(database.db.query.feedItemHistoryEntriesTable.findMany().sync()).toEqual([])
    })

    it('does not duplicate releases when an import inserts a newer item during hydration', async () => {
        await seed('first', 'hidden', 'second')
        let imported = false
        scrape.mockImplementation(async url => {
            if (!imported) {
                imported = true
                await repository.ingestFeedItems([
                    bandcampFeedItem('new', new Date('2026-10-02T00:00:00Z')),
                    bandcampFeedItem('newer', new Date('2026-10-03T00:00:00Z')),
                ])
            }
            return scrapedRelease(url.includes('hidden') ? [] : ['https://audio.example/preview.mp3'])
        })
        const page = await service.loadFeed(0, 2)
        expect(page.map(item => item.id)).toEqual(['first', 'newer'])
        expect(
            (
                await service.loadFeed(
                    0,
                    2,
                    page.map(item => item.id),
                )
            ).map(item => item.id),
        ).toEqual(['new', 'second'])
    })

    it('rehydrates hidden releases so they can return when a track becomes playable', async () => {
        await seed('preorder')
        await expect(service.loadFeed(0, 5)).resolves.toEqual([])
        scrape.mockResolvedValue(scrapedRelease(['https://audio.example/preview.mp3']))
        await expect(service.loadFeed(0, 5)).resolves.toEqual([])
        expect(scrape).toHaveBeenCalledTimes(1)
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000)
        expect((await service.loadFeed(0, 5)).map(item => item.id)).toEqual(['preorder'])
    })

    it.each([
        [true, 'track'],
        [false, 'track'],
        [true, 'album'],
    ] as const)(
        'links open-card retries across a merge (single first: %s, late response: %s)',
        async (singleFirst, late) => {
            const single = bandcampFeedItem('single', new Date(singleFirst ? 1000 : 3000))
            const album = bandcampFeedItem('album', new Date(2000))
            const url = 'https://test.bandcamp.com/track/single'
            single.dedupeIdentifier = url
            single.data = { tralbumType: 'track', tralbumUrl: url }
            if (single.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected single')
            single.source.releaseUrl = url
            const gate = new BandcampRequestGate()
            const decisions = async () => (await journal.view(gate.state, null)).data?.decisions
            const prior = journal.begin(crypto.randomUUID(), 'manual', jest.fn())
            for (const item of [single, album]) {
                prior.notification(
                    [item.data.tralbumUrl],
                    [],
                    () => undefined,
                    () => false,
                )
                await repository.ingestFeedItems([item], undefined, (id, urls) => prior.committed(id, urls))
            }
            journal.complete(prior)
            scrape.mockRejectedValueOnce(new Error('offline'))
            await service.reloadFeedItems([single.id, album.id])
            expect(await decisions()).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ itemId: single.id, hydration: 'failed' }),
                    expect.objectContaining({ itemId: album.id, hydration: 'loaded' }),
                ]),
            )
            const retained = singleFirst ? single.id : album.id
            scrape.mockImplementationOnce(async () => {
                await repository.ingestFeedItems([
                    { ...album, id: 'purchase', purchases: [{ tralbumUrl: url, title: null, fans: [] }] },
                ])
                if (late === 'track') throw new Error('late track error')
                return scrapedRelease([])
            })
            await service.reloadFeedItems([late === 'track' ? single.id : album.id])
            const merged = await decisions()
            expect(merged?.map(row => row.itemId)).toEqual([retained, retained])
            expect(merged?.filter(row => row.hydration).map(row => row.hydration)).toEqual(
                late === 'track' ? ['loaded'] : ['loaded', 'loaded'],
            )
            const requested = singleFirst ? album.id : single.id
            scrape.mockImplementationOnce(async url => {
                expect(requestContext.getStore()?.itemId).toBe(retained)
                expect(url).toBe(album.data.tralbumUrl)
                return scrapedRelease([])
            })
            expect(await service.reloadFeedItems([requested])).toMatchObject([{ id: requested, error: null }])
            expect((await decisions())?.map(row => row.hydration)).toEqual(['loaded', 'loaded'])
        },
    )

    it('hydrates a playable parent album after retaining an unplayable track’s ID', async () => {
        const trackUrl = 'https://test.bandcamp.com/track/unavailable'
        const track = bandcampFeedItem('retained', new Date())
        track.dedupeIdentifier = trackUrl
        track.data = { tralbumUrl: trackUrl, tralbumType: 'track' }
        await repository.ingestFeedItems([track])
        await expect(service.loadFeed(0, 5)).resolves.toEqual([])

        const albumUrl = 'https://test.bandcamp.com/album/playable'
        await repository.ingestFeedItems([
            {
                ...track,
                id: 'album',
                dedupeIdentifier: albumUrl,
                data: { tralbumUrl: albumUrl, tralbumType: 'album' },
                purchases: [{ tralbumUrl: trackUrl, title: null, fans: [] }],
            },
        ])
        scrape.mockResolvedValue(scrapedRelease(['https://audio.example/preview.mp3']))

        const result = await service.loadFeed(0, 5)
        expect(result.map(item => item.id)).toEqual(['retained'])
        expect(result[0]?.data.releaseUrl).toBe(albumUrl)
        expect(scrape).toHaveBeenLastCalledWith(albumUrl)
    })

    it('bounds remembered unplayable releases and rechecks evicted entries', async () => {
        const items = Array.from({ length: 1001 }, (_, index) => bandcampFeedItem(String(index), new Date()))
        await expect(service.hydrateFeed(items)).resolves.toEqual([])
        await expect(service.hydrateFeed(items.slice(0, 1))).resolves.toEqual([])
        expect(scrape).toHaveBeenCalledTimes(1002)
    })

    it('reads the setting on each request and includes unplayable releases when disabled', async () => {
        await seed('preorder')
        await expect(service.loadFeed(0, 5)).resolves.toEqual([])
        settings.patchSettings({ feed: { hideUnplayableReleases: false } })
        expect((await service.loadFeed(0, 5)).map(item => item.id)).toEqual(['preorder'])
    })

    it.each([
        new Error('Unexpected scraper failure'),
        new BandcampApiRedirectException('https://test.bandcamp.com/album/broken', 'Too many page redirects'),
        new FetchFailedException(
            'Failed to fetch page',
            'https://test.bandcamp.com/album/broken',
            new TypeError('Offline'),
            'Check your internet connection and retry.',
        ),
    ])('keeps other releases usable when one page fails: %s', async error => {
        await seed('broken', 'playable')
        scrape.mockImplementation(async url => {
            if (url.endsWith('/broken')) throw error
            return scrapedRelease(['https://audio.example/preview.mp3'])
        })
        const result = service.loadFeed(0, 2)
        await expect(result).resolves.toHaveLength(2)
        expect((await result).find(item => item.id === 'playable')?.data.tracks[0]?.streamUrl).toBe(
            'https://audio.example/preview.mp3',
        )
        expect((await result).find(item => item.id === 'broken')?.error).not.toBeNull()
    })

    it('counts only network starts on feed retries across a cooldown and a cache hit', async () => {
        await seed('first')
        const gate = new BandcampRequestGate()
        const http = new BandcampHttpClient(gate, journal)
        const feed = new FeedBackendService(
            fromPartial<EmailBackendRepository>({}),
            new BandcampApiBackendService(http),
            repository,
            settings,
            journal,
        )
        const html = `<div data-tralbum='${JSON.stringify({
            current: { title: 'Album', type: 'album', id: 1 },
            trackinfo: [],
        })}'></div>`
        const fetch = jest
            .spyOn(undici, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 429 }))
            .mockImplementation(async () => new Response(html))
        await feed.loadFeed(0, 1)
        await feed.reloadFeedItems(['first'])
        jest.spyOn(Date, 'now').mockReturnValue(gate.cooldownUntil + 1)
        await feed.reloadFeedItems(['first'])
        await feed.reloadFeedItems(['first'])
        expect(fetch).toHaveBeenCalledTimes(2)
        const { data } = await http.diagnostics(null)
        expect(data?.requests).toMatchObject([
            { itemId: 'first', retry: 0, status: 429 },
            { itemId: 'first', retry: 1, status: 200 },
        ])
        const traffic = data?.history.filter(row => row.kind === 'traffic') ?? []
        expect(traffic.reduce((count, row) => count + row.retries, 0)).toBe(1)
        expect(traffic.reduce((count, row) => count + row.refused, 0)).toBe(1)
        expect(traffic.reduce((count, row) => count + row.cacheHits, 0)).toBe(1)
    })

    it('reloads requested items in place even after a view, without loading unrelated releases', async () => {
        await seed('first', 'second')
        await service.markFeedItemAsViewed({ id: 'first', emailId: '<first@example.com>', isSnoozed: false })
        scrape.mockResolvedValue(scrapedRelease(['https://audio.example/preview.mp3']))
        const result = await service.reloadFeedItems(['first'])
        expect(result.map(item => item.id)).toEqual(['first'])
        expect(scrape).toHaveBeenCalledTimes(1)
        expect(scrape).toHaveBeenCalledWith('https://test.bandcamp.com/album/first')
    })

    it('keeps hydration errors visible when release playability is unknown', async () => {
        await seed('unreachable')
        scrape.mockRejectedValue(
            new BandcampApiFailedToFetchTralbumException('https://test.bandcamp.com', 404),
        )
        expect((await service.loadFeed(0, 5))[0]?.error).not.toBeNull()
        settings.patchSettings({ feed: { hideUnplayableReleases: false } })
        const items = await service.loadFeed(0, 5)
        expect(items[0]?.error).not.toBeNull()
        expect(
            (
                await repository.listFeedItems({ index: 0, count: 1, snoozeHours: DEFAULT_FEED_SNOOZE_HOURS })
            )[0]?.lastViewedAt,
        ).toBeNull()
    })
})
