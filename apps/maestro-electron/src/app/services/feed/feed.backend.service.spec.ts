import { ImportMeasurements } from '../bandcamp/import-measurements'
import undici, { Response } from 'undici'
import { defer, lastValueFrom, of, Subject, tap, toArray } from 'rxjs'
import { fromPartial } from '@total-typescript/shoehorn'
import {
    DEFAULT_FEED_SNOOZE_HOURS,
    Email,
    EmailImportStreamPacket,
    EmailImportProgress,
    FetchFailedException,
} from '@release-maestro/core'
// eslint-disable-next-line @nx/enforce-module-boundaries -- Shared synthetic fixtures live in fixtures/, per docs/testing.md.
import {
    fansBoughtMusicEmail,
    newReleaseEmail,
    scrapedBandcampAlbum,
    adamFan,
    mayaFan,
    riverFan,
    groupedFansBoughtMusicEmail,
    fansBoughtMusicFeedItem,
    scrapedGroupedAlbum,
} from '../../../../../../fixtures/feed.fixture'
import { createMigratedTestDatabase } from '../../../test/fixtures/database.fixture'
import { BandcampApiBackendService } from '../bandcamp/bandcamp-api.backend.service'
import { BandcampHttpClient } from '../bandcamp/bandcamp-http.client'
import {
    BandcampApiFailedToFetchTralbumException,
    BandcampApiMalformedTralbumDataException,
    BandcampApiRateLimitedException,
    BandcampApiRedirectException,
} from '../bandcamp/bandcamp-api.exceptions'
import { EmailBackendRepository } from '../email/email.backend.repository'
import { SettingsBackendService } from '../settings.backend.service'
import { FeedBackendRepository } from './feed.backend.repository'
import { FeedBackendService } from './feed.backend.service'

const DAY_MS = 24 * 60 * 60 * 1000

const packet = (dateReceived: string, current = 1, total = 1): EmailImportStreamPacket => ({
    current,
    total,
    email: {
        messageId: `<${dateReceived}@example.com>`,
        subject: 'Not a Bandcamp notification',
        dateReceived,
        sender: 'someone@example.com',
        plainBody: '',
        htmlBody: '',
        isRead: false,
        vendor: 'APPLE_MAIL',
    } satisfies Email,
})

const releasePacket = (dateReceived: string, releaseUrl: string): EmailImportStreamPacket => ({
    current: 1,
    total: 1,
    email: {
        messageId: `<${releaseUrl}@example.com>`,
        subject: 'New release from Test Artist',
        dateReceived,
        sender: 'Bandcamp <noreply@bandcamp.com>',
        plainBody: '',
        htmlBody: `<a href="${releaseUrl}">check it out here</a>`,
        isRead: false,
        vendor: 'APPLE_MAIL',
    },
})

describe('FeedBackendService email import', () => {
    let feedRepository: FeedBackendRepository
    let emails$: Subject<EmailImportStreamPacket>
    let loadEmails: jest.MockedFunction<EmailBackendRepository['loadEmails']>
    let mailboxName: string | null
    let service: FeedBackendService
    let scrapeTralbumInfo: jest.MockedFunction<BandcampApiBackendService['scrapeTralbumInfo']>

    beforeEach(() => {
        feedRepository = new FeedBackendRepository(createMigratedTestDatabase().client)
        emails$ = new Subject()
        loadEmails = jest.fn<
            ReturnType<EmailBackendRepository['loadEmails']>,
            Parameters<EmailBackendRepository['loadEmails']>
        >(async () => emails$)
        mailboxName = 'Bandcamp'
        const emailRepository = fromPartial<EmailBackendRepository>({
            loadEmails,
            getMailboxName: () => mailboxName,
        })
        scrapeTralbumInfo = jest.fn<
            ReturnType<BandcampApiBackendService['scrapeTralbumInfo']>,
            Parameters<BandcampApiBackendService['scrapeTralbumInfo']>
        >(async url => ({
            ...scrapedBandcampAlbum,
            type: url.includes('/track/') ? 'track' : 'album',
        }))
        service = new FeedBackendService(
            emailRepository,
            fromPartial<BandcampApiBackendService>({ scrapeTralbumInfo, holdFeedPriority: () => () => {} }),
            feedRepository,
            fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
        )
    })

    const runImport = async (abortController = new AbortController(), measurement?: ImportMeasurements) => {
        const reported: EmailImportProgress[] = []
        const updates = lastValueFrom(
            (
                await service.triggerEmailImport(abortController.signal, measurement?.importId, measurement)
            ).pipe(
                tap(update => {
                    reported.push(update)
                    measurement?.progress(update, 'manual')
                }),
                toArray(),
            ),
        )
        return { updates, abortController, reported }
    }

    it('keeps the automatic empty-feed load outside the preceding burst after two redirects converge', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const http = new BandcampHttpClient()
        const api = new BandcampApiBackendService(http)
        service = new FeedBackendService(
            fromPartial<EmailBackendRepository>({ loadEmails, getMailboxName: () => mailboxName }),
            api,
            feedRepository,
            fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
        )
        const artist = 'https://test.bandcamp.com'
        const starts: number[] = []
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 429 }))
            .mockImplementation(async input => {
                const url = new URL(String(input))
                const start = Date.now()
                // Synthetic sliding limit. A premature feed refresh would be the eleventh start.
                const limited = starts.filter(at => start - at < 30000).length >= 10
                starts.push(start)
                await new Promise(resolve => setTimeout(resolve, 100))
                if (limited) return new Response(null, { status: 429 })
                if (url.origin !== artist)
                    return new Response(null, {
                        status: 302,
                        headers: { Location: artist + '/track/shared' },
                    })
                const type = url.pathname.includes('/track/') ? 'track' : 'album'
                return new Response(
                    `<div data-tralbum='${JSON.stringify({
                        current: { id: 1, title: 'Fixture', type },
                        album_url: '/album/parent',
                        trackinfo: [
                            {
                                id: 1,
                                title: 'Track',
                                duration: 90,
                                title_link: '/track/shared',
                                album_preorder: false,
                                file: { 'mp3-128': 'https://audio.example/sample.mp3' },
                            },
                        ],
                    })}'></div>`,
                )
            })
        try {
            await expect(api.scrapeTralbumInfo(artist + '/album/earlier')).rejects.toBeInstanceOf(
                BandcampApiRateLimitedException,
            )
            await jest.advanceTimersByTimeAsync(7200000)
            const { updates } = await runImport()
            for (let i = 0; i < 9; i++) {
                const url = i < 7 ? artist + '/track/' + i : 'https://alias' + i + '.example/track/shared'
                emails$.next(releasePacket('2026-10-01T21:40:1' + i, url))
            }
            emails$.complete()
            // An empty Feed loads the new album as soon as the import completes.
            const page = updates.then(async progress => {
                expect(progress.at(-1)).toMatchObject({ phase: 'completed', newlyImported: 1 })
                return service.loadFeed(0, 5)
            })
            await jest.advanceTimersByTimeAsync(31000)
            await expect(page).resolves.toMatchObject([{ error: null }])
            expect(starts).toHaveLength(11)
            expect((await http.diagnostics(null)).gate.epoch).toBe(1)
        } finally {
            fetchMock.mockRestore()
            jest.useRealTimers()
        }
    })

    it.each(['announcement first', 'purchase first'])(
        'keeps custom-domain purchases with their announcement and track buyers: %s',
        async order => {
            const albumUrl = 'https://test.bandcamp.com/album/first'
            const trackUrl = 'https://test.bandcamp.com/track/first-track'
            const customOrigin = 'https://label.example.com'
            const fetchMock = jest.spyOn(undici, 'fetch').mockImplementation(async input => {
                const url = new URL(String(input))
                if (url.hostname === 'test.bandcamp.com')
                    return new Response(null, {
                        status: 302,
                        headers: { Location: customOrigin + url.pathname },
                    })
                return new Response(
                    `<div data-tralbum='${JSON.stringify({
                        album_url: '/album/first',
                        current: {
                            title: 'First release',
                            type: url.pathname.includes('/track/') ? 'track' : 'album',
                            id: 123,
                        },
                        trackinfo: [
                            {
                                title: 'First track',
                                id: 456,
                                duration: 120,
                                title_link: customOrigin + '/track/first-track',
                                album_preorder: false,
                                file: { 'mp3-128': 'https://audio.example.com/first.mp3' },
                            },
                        ],
                    })}'></div>`,
                )
            })
            try {
                service = new FeedBackendService(
                    fromPartial<EmailBackendRepository>({ loadEmails, getMailboxName: () => mailboxName }),
                    new BandcampApiBackendService(new BandcampHttpClient()),
                    feedRepository,
                    fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
                )
                const announcement = releasePacket('2026-10-01T21:40:12', albumUrl)
                const purchase = {
                    current: 2,
                    total: 2,
                    email: {
                        ...fansBoughtMusicEmail,
                        htmlBody: fansBoughtMusicEmail.htmlBody.replaceAll(
                            'https://other.bandcamp.com/track/second',
                            trackUrl,
                        ),
                    },
                }
                const { updates } = await runImport()
                for (const email of order === 'announcement first'
                    ? [announcement, purchase]
                    : [purchase, announcement])
                    emails$.next(email)
                emails$.complete()
                await updates
                const stored = await feedRepository.listFeedItems({
                    index: 0,
                    count: 10,
                    snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                })
                expect(stored).toHaveLength(1)
                expect(stored[0]?.dedupeIdentifier).toBe(albumUrl)
                const hydrated = await service.loadFeed(0, 5)
                expect(hydrated).toHaveLength(1)
                expect(hydrated[0]?.data.tracks[0]?.fans).toEqual([adamFan, mayaFan, riverFan])
            } finally {
                fetchMock.mockRestore()
            }
        },
    )

    it.each([
        ['album/first', null],
        ['track/single', 1],
    ] as const)(
        'groups a custom-domain %s redirected to Bandcamp and plays the announced track',
        async (path, expectedIndex) => {
            const custom = `https://music.artist.example/${path}`
            const album = 'https://test.bandcamp.com/album/first'
            const track = 'https://test.bandcamp.com/track/second'
            const target = expectedIndex === null ? album : track
            const fetchMock = jest.spyOn(undici, 'fetch').mockImplementation(async input => {
                if (String(input) === custom)
                    return new Response(null, { status: 302, headers: { Location: target } })
                const data = {
                    current: { title: 'First', type: String(input) === track ? 'track' : 'album', id: 123 },
                    album_url: '/album/first',
                    trackinfo: ['first', 'second'].map(title => ({
                        title,
                        title_link: `/track/${title}`,
                        duration: 123,
                        album_preorder: false,
                        file: { 'mp3-128': `https://audio.example/${title}.mp3` },
                    })),
                }
                return new Response(`<div data-tralbum='${JSON.stringify(data)}'></div>`)
            })
            try {
                service = new FeedBackendService(
                    fromPartial<EmailBackendRepository>({ loadEmails, getMailboxName: () => mailboxName }),
                    new BandcampApiBackendService(new BandcampHttpClient()),
                    feedRepository,
                    fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
                )
                const { updates } = await runImport()
                emails$.next(releasePacket('2026-10-02T10:00:00Z', custom))
                emails$.next({
                    current: 2,
                    total: 2,
                    email: {
                        ...fansBoughtMusicEmail,
                        htmlBody: `<div class="item-tralbum-text"><a href="${album}">First</a>
                    <div class="bought-by"><a href="${adamFan.profileUrl}">${adamFan.name}</a></div></div>`,
                    },
                })
                emails$.complete()
                expect((await updates).at(-1)).toMatchObject({ phase: 'completed', newlyImported: 1 })
                const hydrated = await service.loadFeed(0, 5)
                expect(hydrated).toHaveLength(1)
                expect(hydrated[0]?.data).toMatchObject({
                    releaseUrl: album,
                    announcedTrackIndex: expectedIndex,
                    fans: [{ profileUrl: adamFan.profileUrl }],
                })
            } finally {
                fetchMock.mockRestore()
            }
        },
    )

    it.each([200, 404])('keeps a custom redirect to an unreadable Bandcamp album (HTTP %i)', async status => {
        const custom = 'https://label.example/album/alias'
        const target = fansBoughtMusicFeedItem.data.tralbumUrl
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockImplementation(async input =>
                String(input) === custom
                    ? new Response(null, { status: 302, headers: { Location: target } })
                    : new Response('No album data', { status }),
            )
        try {
            service = new FeedBackendService(
                fromPartial<EmailBackendRepository>({ loadEmails, getMailboxName: () => mailboxName }),
                new BandcampApiBackendService(new BandcampHttpClient()),
                feedRepository,
                fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
            )
            const { updates } = await runImport()
            emails$.next(releasePacket('2026-10-02T10:00:00Z', custom))
            emails$.complete()
            expect((await updates).at(-1)).toMatchObject({ phase: 'completed' })
            await feedRepository.ingestFeedItems([fansBoughtMusicFeedItem])
            expect(
                await feedRepository.listFeedItems({
                    index: 0,
                    count: 5,
                    snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                }),
            ).toMatchObject([
                {
                    source: { releaseUrl: target },
                    purchases: fansBoughtMusicFeedItem.purchases,
                },
            ])
        } finally {
            fetchMock.mockRestore()
        }
    })

    it('counts a viewed release that a newer announcement brings back as newly imported', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: new Date('2026-10-02T10:00:00Z') })
        try {
            const albumUrl = 'https://test.bandcamp.com/album/resurfaced'
            const importEmails = async (...emails: EmailImportStreamPacket[]) => {
                emails$ = new Subject()
                const { updates } = await runImport()
                for (const email of emails) emails$.next(email)
                emails$.complete()
                return (await updates).at(-1)
            }
            await importEmails(releasePacket('2026-10-01T21:40:12', albumUrl))
            const [stored] = await feedRepository.listFeedItems({
                index: 0,
                count: 1,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            })
            if (!stored) throw new Error('The announcement was not stored')
            await feedRepository.markFeedItemViewed({
                id: stored.id,
                emailId: stored.source.messageId,
                isSnoozed: false,
            })

            // A caught-up feed reloads only when the import reports new releases.
            jest.setSystemTime(new Date('2026-10-16T10:00:00Z'))
            await expect(importEmails(releasePacket('2026-10-15T21:40:12', albumUrl))).resolves.toMatchObject(
                {
                    phase: 'completed',
                    newlyImported: 1,
                },
            )
        } finally {
            jest.useRealTimers()
        }
    })

    it('completes an empty export without reporting queued processing', async () => {
        const { updates } = await runImport()
        emails$.complete()

        expect((await updates).map(update => update.phase)).toEqual(['completed'])
    })

    it('advances processing for each email in a five-email import while later lookups are pending', async () => {
        const finishLookups: (() => void)[] = []
        scrapeTralbumInfo.mockImplementation(
            () =>
                new Promise(resolve => {
                    finishLookups.push(() => resolve({ ...scrapedBandcampAlbum, type: 'track' }))
                }),
        )
        const { updates, reported } = await runImport()
        for (let current = 1; current <= 5; current++) {
            emails$.next({
                ...releasePacket(
                    '2026-10-01T21:40:12',
                    `https://test.bandcamp.com/track/progress-${current}`,
                ),
                current,
                total: 5,
            })
        }
        emails$.complete()

        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(finishLookups).toHaveLength(5)
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 0, total: 5 })
            for (let index = 0; index < 4; index++) {
                finishLookups[index]?.()
                await new Promise<void>(resolve => setImmediate(resolve))
                expect(reported.at(-1)).toEqual({ phase: 'finishing', current: index + 1, total: 5 })
                expect(
                    await feedRepository.listFeedItems({
                        index: 0,
                        count: 5,
                        snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                    }),
                ).toHaveLength(index + 1)
                expect(reported.some(update => update.phase === 'completed')).toBe(false)
            }
        } finally {
            for (const finish of finishLookups) finish()
            await updates
        }

        expect(reported.filter(update => update.phase === 'finishing')).toEqual(
            Array.from({ length: 6 }, (_, current) => ({ phase: 'finishing', current, total: 5 })),
        )
        expect(reported.at(-1)).toMatchObject({ phase: 'completed', totalProcessed: 5 })
    })

    it('reports processing after export while queued batches are still resolving releases', async () => {
        let finishLookup = () => {}
        scrapeTralbumInfo.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finishLookup = () => resolve(scrapedBandcampAlbum)
                }),
        )
        const { updates, reported } = await runImport()
        emails$.next({ current: 1, total: 51, email: fansBoughtMusicEmail })
        for (let current = 2; current <= 51; current++)
            emails$.next(packet('2026-10-01T21:40:12', current, 51))
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 0, total: 51 })
            await expect(
                feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp'),
            ).resolves.toBeNull()
        } finally {
            finishLookup()
            await updates
        }
        expect(reported.at(-1)).toMatchObject({ phase: 'completed', totalProcessed: 51 })
        const afterExport = reported.slice(reported.findIndex(update => update.phase === 'finishing'))
        expect(afterExport).toEqual([
            { phase: 'finishing', current: 0, total: 51 },
            { phase: 'finishing', current: 50, total: 51 },
            { phase: 'finishing', current: 51, total: 51 },
            expect.objectContaining({ phase: 'completed', totalProcessed: 51 }),
        ])
    })

    it.each(['resume', 'cancel'])(
        'holds further file reads behind a stalled lookup until %s',
        async action => {
            let finish!: () => void
            scrapeTralbumInfo.mockImplementationOnce(
                (_url, signal) =>
                    new Promise((resolve, reject) => {
                        finish = () => resolve(scrapedBandcampAlbum)
                        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
                    }),
            )
            const { updates, abortController } = await runImport()
            const waitForCapacity = loadEmails.mock.calls[0]![4]
            emails$.next(releasePacket('2026-10-01T10:00:00', 'https://test.bandcamp.com/track/held'))
            for (let i = 2; i <= 100; i++) {
                await waitForCapacity()
                emails$.next(packet('2026-10-01T10:00:00', i, 101))
            }

            const resumed = jest.fn()
            const waiting = Promise.resolve(waitForCapacity()).then(resumed)
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(resumed).not.toHaveBeenCalled()
            if (action === 'cancel') abortController.abort()
            else finish()
            await waiting
            if (action === 'resume') emails$.next(packet('2026-10-01T10:00:00', 101, 101))
            emails$.complete()
            expect((await updates).at(-1)).toMatchObject(
                action === 'cancel' ? { phase: 'cancelled' } : { phase: 'completed', totalProcessed: 101 },
            )
        },
    )

    it('combines ready emails behind a slow lookup into bounded saves', async () => {
        let finishLookup = () => {}
        scrapeTralbumInfo.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finishLookup = () => resolve({ ...scrapedBandcampAlbum, type: 'track' })
                }),
        )
        const ingest = jest.spyOn(feedRepository, 'ingestFeedItems')
        const decision = jest.fn()
        const measurement = new ImportMeasurements(crypto.randomUUID(), 'manual', decision, jest.fn())
        const { updates, reported } = await runImport(undefined, measurement)
        for (let current = 1; current <= 121; current++) {
            emails$.next({
                ...releasePacket(
                    '2026-10-01T21:40:12',
                    current === 1
                        ? 'https://test.bandcamp.com/track/slow-head'
                        : `https://test.bandcamp.com/album/ready-${current}`,
                ),
                current,
                total: 121,
            })
        }
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(ingest).not.toHaveBeenCalled()
        } finally {
            finishLookup()
            await updates
        }
        expect(ingest.mock.calls.map(([items]) => items.length)).toEqual([50, 50, 21])
        expect(measurement.snapshot()).toMatchObject({
            mode: 'full',
            checkpoint: 'advanced',
            saved: 121,
            lookups: 1,
            maxHeld: 120,
            items: 121,
        })
        expect(decision.mock.calls[0]?.[0]).toMatchObject({
            notification: 1,
            lookup: 1,
            itemId: expect.any(String),
        })
        expect(reported.filter(update => update.phase === 'finishing').map(update => update.current)).toEqual(
            [0, 50, 100, 121],
        )
        expect(reported.at(-1)).toMatchObject({ phase: 'completed', totalProcessed: 121 })
    })

    it('settles an earlier save before reporting a later lookup failure', async () => {
        let finishLookup = () => {}
        let failLookup = () => {}
        let finishSaving = () => {}
        const saving = new Promise<void>(resolve => (finishSaving = resolve))
        scrapeTralbumInfo
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        finishLookup = () => resolve({ ...scrapedBandcampAlbum, type: 'track' })
                    }),
            )
            .mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        failLookup = () => reject(new Error('Late lookup failure'))
                    }),
            )
        const ingest = feedRepository.ingestFeedItems.bind(feedRepository)
        const writing = jest
            .spyOn(feedRepository, 'ingestFeedItems')
            .mockImplementationOnce(async (...args) => {
                await saving
                return ingest(...args)
            })
        const { updates, reported } = await runImport()
        emails$.next(releasePacket('2026-10-01T21:40:12', 'https://test.bandcamp.com/track/saved-first'))
        emails$.next(releasePacket('2026-10-01T21:40:12', 'https://test.bandcamp.com/track/fails-second'))
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            finishLookup()
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(writing).toHaveBeenCalledTimes(1)
            failLookup()
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 0, total: 2 })
            expect(reported.some(update => update.phase === 'error')).toBe(false)
        } finally {
            finishLookup()
            failLookup()
            finishSaving()
            await updates
        }
        expect(reported.at(-1)).toEqual({ phase: 'error', errorMessage: 'Late lookup failure' })
        expect(reported.filter(update => update.phase === 'finishing')).toEqual([
            { phase: 'finishing', current: 0, total: 2 },
            { phase: 'finishing', current: 1, total: 2 },
        ])
        expect(
            await feedRepository.listFeedItems({
                index: 0,
                count: 5,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            }),
        ).toHaveLength(1)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('carries completed emails into finishing and advances only after the next batch is saved', async () => {
        let finishSaving = () => {}
        const saving = new Promise<void>(resolve => (finishSaving = resolve))
        const ingest = feedRepository.ingestFeedItems.bind(feedRepository)
        let batches = 0
        jest.spyOn(feedRepository, 'ingestFeedItems').mockImplementation(async (...args) => {
            if (++batches === 2) await saving
            return ingest(...args)
        })
        const { updates, reported } = await runImport()
        // Skipped and unrelated emails still count as handled, even when they produce no releases.
        emails$.next({ current: 1, total: 100, email: null })
        for (let current = 2; current <= 50; current++)
            emails$.next(packet('2026-10-01T21:40:12', current, 100))
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(reported.every(update => update.phase === 'processing')).toBe(true)
        for (let current = 51; current <= 100; current++)
            emails$.next(packet('2026-10-01T21:40:12', current, 100))
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(batches).toBe(2)
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 50, total: 100 })
        } finally {
            finishSaving()
            await updates
        }
        expect(reported.filter(update => update.phase === 'finishing')).toEqual([
            { phase: 'finishing', current: 50, total: 100 },
            { phase: 'finishing', current: 100, total: 100 },
        ])
        expect(reported.at(-1)).toMatchObject({ phase: 'completed', totalProcessed: 100, skippedEmails: 1 })
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('cancels queued processing after export without advancing the checkpoint', async () => {
        let lookupStarted = () => {}
        const started = new Promise<void>(resolve => (lookupStarted = resolve))
        scrapeTralbumInfo.mockImplementationOnce(
            (_url, signal) =>
                new Promise((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
                    lookupStarted()
                }),
        )
        const { updates, reported, abortController } = await runImport()
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()
        await started
        try {
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 0, total: 1 })
        } finally {
            abortController.abort()
            await updates
        }
        expect(reported.at(-1)).toEqual({ phase: 'cancelled' })
        expect(
            reported.filter(update => ['completed', 'cancelled', 'error'].includes(update.phase)),
        ).toHaveLength(1)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
        expect(await service.hasFeed()).toBe(false)
    })

    it('settles active and buffered lookups on cancellation and keeps committed results', async () => {
        const remember = jest.fn()
        const measure = new ImportMeasurements(crypto.randomUUID(), 'manual', remember, jest.fn())
        scrapeTralbumInfo.mockImplementation(
            (_url, signal) =>
                new Promise((_resolve, reject) => {
                    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
                }),
        )
        const { updates, abortController } = await runImport(undefined, measure)
        for (let i = 1; i <= 60; i++)
            emails$.next({
                ...releasePacket(
                    '2026-10-01T21:40:12',
                    'https://test.bandcamp.com/' + (i <= 50 ? 'album/' : 'track/') + i,
                ),
                current: i,
                total: 60,
            })
        emails$.complete()
        await new Promise<void>(resolve => setImmediate(resolve))
        abortController.abort()
        await updates
        expect(measure.snapshot()).toMatchObject({ outcome: 'cancelled', saved: 50, newlyImported: 50 })
        expect(remember.mock.calls.slice(-10).map(([row]) => row.result)).toEqual(Array(10).fill('cancelled'))
    })
    it('limits parent lookups while importing an email with many purchased tracks', async () => {
        let active = 0
        let peak = 0
        scrapeTralbumInfo.mockImplementation(async () => {
            active++
            peak = Math.max(peak, active)
            await new Promise<void>(resolve => setImmediate(resolve))
            active--
            return {
                ...scrapedBandcampAlbum,
                type: 'track',
                parentAlbumUrl: 'https://test.bandcamp.com/album/first',
            }
        })
        const { updates } = await runImport()
        emails$.next({
            current: 1,
            total: 1,
            email: {
                ...fansBoughtMusicEmail,
                htmlBody: Array.from(
                    { length: 12 },
                    (_, index) => `<a href="https://test.bandcamp.com/track/purchase-${index}">Track</a>`,
                ).join(''),
            },
        })
        emails$.complete()

        await expect(updates).resolves.toContainEqual(expect.objectContaining({ phase: 'completed' }))
        expect(peak).toBe(8)
        expect(scrapeTralbumInfo).toHaveBeenCalledTimes(12)
    })

    it('does not save ready emails held during export after cancellation', async () => {
        const ingest = jest.spyOn(feedRepository, 'ingestFeedItems')
        const { updates, abortController } = await runImport()
        for (let current = 1; current <= 5; current++)
            emails$.next(
                releasePacket('2026-10-01T21:40:12', `https://test.bandcamp.com/album/cancel-${current}`),
            )
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(ingest).not.toHaveBeenCalled()
        abortController.abort()
        emails$.complete()
        await expect(updates).resolves.toContainEqual({ phase: 'cancelled' })
        expect(ingest).not.toHaveBeenCalled()
        expect(await service.hasFeed()).toBe(false)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('keeps lookup slots filled across the former fifty-email boundary', async () => {
        const trackUrl = (index: number) => `https://test.bandcamp.com/track/boundary-${index}`
        const finishLookups = new Map<string, () => void>()
        let active = 0
        let peak = 0
        scrapeTralbumInfo.mockImplementation(
            url =>
                new Promise(resolve => {
                    active++
                    peak = Math.max(peak, active)
                    finishLookups.set(url, () => {
                        active--
                        finishLookups.delete(url)
                        resolve({ ...scrapedBandcampAlbum, type: 'track' })
                    })
                }),
        )
        const { updates, reported } = await runImport()
        for (let current = 1; current <= 60; current++)
            emails$.next({ ...releasePacket('2026-10-01T21:40:12', trackUrl(current)), current, total: 60 })
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            for (let current = 1; current < 50; current++) {
                const finish = finishLookups.get(trackUrl(current))
                if (!finish) throw new Error(`Lookup ${current} did not start`)
                finish()
                await new Promise<void>(resolve => setImmediate(resolve))
            }
            expect(scrapeTralbumInfo).toHaveBeenCalledWith(trackUrl(51), expect.any(AbortSignal), 'import')
            expect(peak).toBe(8)
            expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 49, total: 60 })
        } finally {
            while (finishLookups.size > 0) {
                for (const finish of [...finishLookups.values()]) finish()
                await new Promise<void>(resolve => setImmediate(resolve))
            }
            await updates
        }
        expect(reported.at(-1)).toMatchObject({ phase: 'completed', totalProcessed: 60 })
    })

    it('overlaps parent lookups across single-track emails and ingests them in email order', async () => {
        const trackUrls = Array.from(
            { length: 4 },
            (_, index) => `https://test.bandcamp.com/track/single-${index}`,
        )
        const finishLookups: (() => void)[] = []
        scrapeTralbumInfo.mockImplementation(
            () =>
                new Promise(resolve => {
                    finishLookups.push(() => resolve({ ...scrapedBandcampAlbum, type: 'track' }))
                }),
        )
        const ingestFeedItems = jest.spyOn(feedRepository, 'ingestFeedItems')
        const { updates, reported } = await runImport()
        for (const url of trackUrls) emails$.next(releasePacket('2026-10-01T21:40:12', url))
        emails$.complete()
        await new Promise<void>(resolve => setImmediate(resolve))

        expect(finishLookups).toHaveLength(4)
        finishLookups[3]?.()
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(reported.at(-1)).toEqual({ phase: 'finishing', current: 0, total: 4 })
        for (const finish of finishLookups.slice(0, 3).reverse()) finish()
        await expect(updates).resolves.toContainEqual(expect.objectContaining({ phase: 'completed' }))
        expect(ingestFeedItems.mock.calls[0]?.[0].map(item => item.dedupeIdentifier)).toEqual(trackUrls)
    })

    it('deduplicates a pending track lookup across different emails', async () => {
        const trackUrl = 'https://test.bandcamp.com/track/repeated-purchase'
        let finishLookup = () => {}
        scrapeTralbumInfo.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finishLookup = () => resolve({ ...scrapedBandcampAlbum, type: 'track' })
                }),
        )
        const { updates } = await runImport()
        for (let current = 1; current <= 2; current++) {
            emails$.next({
                current,
                total: 2,
                email: {
                    ...newReleaseEmail,
                    messageId: `<repeated-${current}@example.com>`,
                    htmlBody: `<a href="${trackUrl}">check it out here</a>`,
                },
            })
        }
        emails$.complete()
        try {
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(scrapeTralbumInfo).toHaveBeenCalledTimes(1)
        } finally {
            finishLookup()
            await updates
        }
        expect(scrapeTralbumInfo).toHaveBeenCalledTimes(1)
        expect(await updates).toContainEqual(
            expect.objectContaining({
                phase: 'completed',
                totalProcessed: 2,
                newlyImported: 1,
            }),
        )
    })

    it('keeps safe retry and terminal lookup causes after request details expire', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const warn = jest.spyOn(console, 'warn').mockImplementation()
        try {
            const url = 'https://other.bandcamp.com/track/second?token=private'
            scrapeTralbumInfo
                .mockRejectedValueOnce(
                    new FetchFailedException(
                        'Private',
                        url,
                        new DOMException('Private', 'TimeoutError'),
                        'Retry',
                    ),
                )
                .mockRejectedValueOnce(
                    new FetchFailedException(
                        'Private',
                        url,
                        new TypeError('fetch failed', { cause: { code: 'ENOTFOUND', hostname: 'private' } }),
                        'Retry',
                    ),
                )
                .mockRejectedValue(new BandcampApiFailedToFetchTralbumException(url, 503))
            const { updates } = await runImport()
            emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
            emails$.complete()
            await jest.advanceTimersByTimeAsync(1500)
            expect((await updates).at(-1)?.phase).toBe('error')
            expect(warn).toHaveBeenCalledWith(
                '[main:feed] feed.lookup.retry',
                expect.objectContaining({ attempt: 1, errorName: 'TimeoutError' }),
            )
            expect(warn).toHaveBeenCalledWith(
                '[main:feed] feed.lookup.retry',
                expect.objectContaining({ attempt: 2, errorName: 'TypeError', errorCode: 'ENOTFOUND' }),
            )
            expect(warn).toHaveBeenCalledWith(
                '[main:feed] feed.lookup.failed',
                expect.objectContaining({ httpStatus: 503 }),
            )
            expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|bandcamp\.com/i)
        } finally {
            warn.mockRestore()
            jest.useRealTimers()
        }
    })

    it('excludes a cancelled backoff from the number of lookup retries', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        try {
            const measure = new ImportMeasurements(crypto.randomUUID(), 'manual', jest.fn(), jest.fn())
            scrapeTralbumInfo.mockRejectedValueOnce(
                new BandcampApiFailedToFetchTralbumException('https://other.bandcamp.com/track/second', 503),
            )
            const { updates, abortController } = await runImport(undefined, measure)
            emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
            emails$.complete()
            await jest.advanceTimersByTimeAsync(100)
            abortController.abort()
            await expect(updates).resolves.toContainEqual({ phase: 'cancelled' })
            expect(scrapeTralbumInfo).toHaveBeenCalledTimes(1)
            expect(measure.snapshot()).toMatchObject({ retries: 0, outcome: 'cancelled' })
        } finally {
            jest.useRealTimers()
        }
    })

    it('retries a temporary network lookup failure before completing the import', async () => {
        scrapeTralbumInfo.mockRejectedValueOnce(
            new FetchFailedException(
                'Failed to fetch tralbum',
                'https://other.bandcamp.com/track/second',
                new Error('Temporary DNS failure'),
                'Retry',
            ),
        )
        const measure = new ImportMeasurements(crypto.randomUUID(), 'manual', jest.fn(), jest.fn())
        const { updates } = await runImport(undefined, measure)
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()

        await expect(updates).resolves.toContainEqual(expect.objectContaining({ phase: 'completed' }))
        expect(scrapeTralbumInfo).toHaveBeenCalledTimes(2)
        expect(measure.snapshot()).toMatchObject({ retries: 1, outcome: 'completed' })
        await expect(
            feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp'),
        ).resolves.not.toBeNull()
    })

    it('stops the exporter when a processing failure makes the remaining export unusable', async () => {
        loadEmails.mockImplementation(async (_vendor, signal) => {
            signal.addEventListener('abort', () => emails$.complete(), { once: true })
            return emails$
        })
        scrapeTralbumInfo.mockRejectedValue(new Error('Lookup failed'))
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 100, email: fansBoughtMusicEmail })
        for (let current = 2; current <= 50; current++)
            emails$.next(packet('2026-10-01T21:40:12', current, 100))

        await expect(updates).resolves.toContainEqual({ phase: 'error', errorMessage: 'Lookup failed' })
        expect(loadEmails.mock.calls[0]?.[1].aborted).toBe(true)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('keeps the checkpoint and reports a rate limit without retrying beyond the HTTP client budget', async () => {
        scrapeTralbumInfo.mockRejectedValue(
            new BandcampApiRateLimitedException(
                'https://other.bandcamp.com/track/second',
                new Date(Date.now() + 120_000),
            ),
        )
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()

        await expect(updates).resolves.toContainEqual({
            phase: 'error',
            errorMessage: 'Bandcamp is limiting requests. Please try again later.',
        })
        expect(scrapeTralbumInfo).toHaveBeenCalledTimes(1)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('groups bought tracks under their album and attributes each track to its fans', async () => {
        scrapeTralbumInfo.mockImplementation(async url => ({
            ...scrapedGroupedAlbum,
            type: url.includes('/track/') ? 'track' : 'album',
            parentAlbumUrl: url.includes('/track/') ? 'https://test.bandcamp.com/album/first' : null,
        }))
        const { updates } = await runImport()
        emails$.next({
            current: 1,
            total: 1,
            email: {
                ...groupedFansBoughtMusicEmail,
                htmlBody: groupedFansBoughtMusicEmail.htmlBody.replaceAll(
                    'https://test.bandcamp.com',
                    'http://test.bandcamp.com',
                ),
            },
        })
        emails$.complete()

        await expect(updates).resolves.toContainEqual({
            phase: 'completed',
            totalProcessed: 1,
            totalImported: 1,
            newlyImported: 1,
        })
        const hydrated = await service.loadFeed(0, 10)
        expect(hydrated).toHaveLength(1)
        expect(hydrated[0]?.data).toMatchObject({
            releaseUrl: 'https://test.bandcamp.com/album/first',
            releaseType: 'album',
            fans: [adamFan, mayaFan, riverFan],
        })
        expect(hydrated[0]?.data.tracks.map(track => track.fans)).toEqual([
            [adamFan, mayaFan, riverFan],
            [adamFan, mayaFan],
        ])
    })

    it('answers a reimported track from its stored album, but asks Bandcamp again for a stored track', async () => {
        const trackUrl = (index: number) => `https://test.bandcamp.com/track/reimported-${index}`
        const albumUrl = 'https://test.bandcamp.com/album/first'
        scrapeTralbumInfo.mockImplementation(async url => ({
            ...scrapedGroupedAlbum,
            type: url.includes('/track/') ? 'track' : 'album',
            parentAlbumUrl: url === trackUrl(1) ? albumUrl : null,
        }))
        const importEmails = async (...emails: EmailImportStreamPacket[]) => {
            emails$ = new Subject()
            const { updates } = await runImport()
            for (const email of emails) emails$.next(email)
            emails$.complete()
            expect((await updates).at(-1)?.phase).toBe('completed')
        }
        const emails = [
            releasePacket('2026-10-01T21:40:12', trackUrl(1)),
            releasePacket('2026-10-02T21:40:12', trackUrl(2)),
        ]

        await importEmails(...emails)
        expect(scrapeTralbumInfo).toHaveBeenCalledTimes(2)

        scrapeTralbumInfo.mockClear()
        await importEmails(...emails)
        // The album answers for the first track; the standalone second track could since have gained one.
        expect(scrapeTralbumInfo.mock.calls.map(([url]) => url)).toEqual([trackUrl(2)])
        const stored = await feedRepository.listFeedItems({
            index: 0,
            count: 10,
            snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
        })
        expect(stored.map(item => item.data.tralbumUrl).sort()).toEqual([albumUrl, trackUrl(2)])
    })

    it('rechecks a redirected standalone track at its Bandcamp address until it has an album', async () => {
        const custom = 'https://label.example/track/alias'
        const target = 'https://test.bandcamp.com/track/second'
        const album = 'https://test.bandcamp.com/album/first'
        const replay = async () => {
            emails$ = new Subject()
            const { updates } = await runImport()
            emails$.next(releasePacket('2026-10-01T21:40:12', custom))
            emails$.complete()
            expect((await updates).at(-1)?.phase).toBe('completed')
            return feedRepository.listFeedItems({
                index: 0,
                count: 5,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            })
        }
        scrapeTralbumInfo.mockResolvedValueOnce({
            ...scrapedGroupedAlbum,
            type: 'track',
            parentAlbumUrl: null,
            bandcampUrl: target,
        })
        await replay()
        scrapeTralbumInfo.mockImplementationOnce(async url => {
            throw new BandcampApiFailedToFetchTralbumException(url, 404)
        })
        expect(await replay()).toMatchObject([{ data: { tralbumUrl: target } }])
        scrapeTralbumInfo.mockResolvedValueOnce({
            ...scrapedGroupedAlbum,
            type: 'track',
            parentAlbumUrl: album,
        })
        expect(await replay()).toMatchObject([
            { data: { tralbumUrl: album }, source: { releaseUrl: target } },
        ])
        await replay()
        expect(scrapeTralbumInfo.mock.calls.map(([url]) => url)).toEqual([custom, target, target])
    })

    it('leaves an offline album lookup uncovered so the next import can retry it', async () => {
        scrapeTralbumInfo.mockRejectedValueOnce(new Error('Offline'))
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 1, email: groupedFansBoughtMusicEmail })
        emails$.complete()

        const reported = await updates
        expect(reported.map(update => update.phase)).toEqual(['processing', 'finishing', 'error'])
        expect(reported.at(-1)).toEqual({ phase: 'error', errorMessage: 'Offline' })
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
        expect(await service.hasFeed()).toBe(false)
    })

    it('reports a lookup error after the exporter drains its remaining progress', async () => {
        scrapeTralbumInfo.mockRejectedValue(new Error('Offline'))
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 51, email: groupedFansBoughtMusicEmail })
        for (let current = 2; current <= 50; current++) {
            emails$.next(packet('2026-10-01T21:40:12', current, 51))
        }
        // The first batch fails while Apple Mail is still exporting the rest.
        await new Promise<void>(resolve => setImmediate(resolve))
        emails$.next(packet('2026-10-01T21:40:12', 51, 51))
        emails$.complete()

        const reported = await updates
        expect(reported.at(-1)).toEqual({ phase: 'error', errorMessage: 'Offline' })
        expect(reported.filter(update => update.phase === 'error')).toHaveLength(1)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it.each([
        ...[403, 404, 410, 451].map(
            status =>
                new BandcampApiFailedToFetchTralbumException(
                    'https://other.bandcamp.com/track/second',
                    status,
                ),
        ),
        new BandcampApiRedirectException('https://other.bandcamp.com/track/second', 'Redirect loop'),
        new BandcampApiMalformedTralbumDataException(
            'https://other.bandcamp.com/track/second',
            new Error('No tralbum data'),
        ),
    ])('keeps a bought track and its fans when its parent cannot be read: %s', async error => {
        scrapeTralbumInfo.mockRejectedValue(error)
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()

        await expect(updates).resolves.toContainEqual(expect.objectContaining({ phase: 'completed' }))
        const hydrated = await service.loadFeed(0, 10)
        expect(hydrated.find(item => item.data.releaseType === 'track')?.data).toMatchObject({
            releaseUrl: 'https://other.bandcamp.com/track/second',
            fans: [mayaFan, riverFan],
        })
    })

    it('cancels a pending parent lookup without advancing the checkpoint', async () => {
        const abortController = new AbortController()
        scrapeTralbumInfo.mockImplementation((_url, signal) => {
            expect(signal).toBe(loadEmails.mock.calls[0]?.[1])
            return new Promise((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
                abortController.abort()
            })
        })
        const { updates } = await runImport(abortController)
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()

        await expect(updates).resolves.toContainEqual({ phase: 'cancelled' })
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
        expect(await service.hasFeed()).toBe(false)
    })

    it('imports and hydrates each distinct album and track from a fan-purchase notification', async () => {
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
        emails$.complete()

        await expect(updates).resolves.toContainEqual({
            phase: 'completed',
            totalProcessed: 1,
            totalImported: 2,
            newlyImported: 2,
        })
        const stored = await feedRepository.listFeedItems({
            index: 0,
            count: 10,
            snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
        })
        expect(new Set(stored.map(item => item.id)).size).toBe(2)
        expect(stored.map(item => item.dedupeIdentifier).sort()).toEqual([
            'https://other.bandcamp.com/track/second',
            'https://test.bandcamp.com/album/first',
        ])
        for (const item of stored) {
            expect(item).toMatchObject({
                eventDate: new Date(fansBoughtMusicEmail.dateReceived),
                source: {
                    type: 'EMAIL.BANDCAMP_FANS_BOUGHT_MUSIC',
                    messageId: fansBoughtMusicEmail.messageId,
                    isRead: true,
                },
                isSnoozed: false,
                lastViewedAt: null,
            })
        }
        const hydrated = await service.loadFeed(0, 10)
        expect(hydrated).toHaveLength(2)
        for (const item of hydrated) {
            expect(item.sourceType).toBe('EMAIL.BANDCAMP_FANS_BOUGHT_MUSIC')
            expect(item.data.emailId).toBe(fansBoughtMusicEmail.messageId)
            expect(item.data.tracks).toEqual(
                scrapedBandcampAlbum.tracks.map(track => ({ ...track, fans: item.data.fans })),
            )
            expect(item.data.iframeUrl).toContain(`/${item.data.releaseType}=123/`)
        }
        expect(hydrated.map(item => item.data.releaseType).sort()).toEqual(['album', 'track'])
        expect(hydrated.find(item => item.data.releaseType === 'album')?.data.fans).toEqual([adamFan])
        expect(hydrated.find(item => item.data.releaseType === 'track')?.data.fans).toEqual([
            mayaFan,
            riverFan,
        ])
    })

    it('deduplicates fan purchases on reimport and against new-release notifications', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'], now: new Date('2026-10-02T10:00:00Z') })
        try {
            const { updates } = await runImport()
            emails$.next({ current: 1, total: 2, email: newReleaseEmail })
            emails$.next({ current: 2, total: 2, email: fansBoughtMusicEmail })
            emails$.complete()
            await updates
            const firstItems = await feedRepository.listFeedItems({
                index: 0,
                count: 10,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            })
            expect(firstItems).toHaveLength(2)
            expect(firstItems.find(item => item.data.tralbumUrl.includes('/album/'))?.source.type).toBe(
                'EMAIL.BANDCAMP_NEW_RELEASE',
            )

            jest.setSystemTime(new Date('2026-10-02T10:00:01Z'))
            emails$ = new Subject()
            const next = await runImport()
            emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
            emails$.complete()
            await expect(next.updates).resolves.toContainEqual({
                phase: 'completed',
                totalProcessed: 1,
                totalImported: 2,
                newlyImported: 0,
            })
            expect(
                await feedRepository.listFeedItems({
                    index: 0,
                    count: 10,
                    snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
                }),
            ).toEqual(firstItems)
        } finally {
            jest.useRealTimers()
        }
    })

    it.each([
        [
            new BandcampApiFailedToFetchTralbumException('https://test.bandcamp.com/album/first', 404),
            'The Bandcamp track or album could not be found',
            true,
        ],
        [
            new BandcampApiRateLimitedException(
                'https://test.bandcamp.com/album/first',
                new Date(Date.now() + 120_000),
            ),
            'Bandcamp is limiting requests. Please try again later.',
            false,
        ],
    ])(
        'retains a failed fan purchase while other releases hydrate: %s',
        async (error, message, isPermanent) => {
            const { updates } = await runImport()
            emails$.next({ current: 1, total: 1, email: fansBoughtMusicEmail })
            emails$.complete()
            await updates
            scrapeTralbumInfo.mockRejectedValueOnce(error)

            const hydrated = await service.loadFeed(0, 10)
            expect(hydrated).toHaveLength(2)
            expect(hydrated.filter(item => item.error)).toHaveLength(1)
            const failed = hydrated.find(item => item.error)
            expect(failed).toMatchObject({
                sourceType: 'EMAIL.BANDCAMP_FANS_BOUGHT_MUSIC',
                error: { message },
            })
            // Only a refused release can be passed for good.
            expect(failed?.error?.isPermanent ?? false).toBe(isPermanent)
            expect(failed?.data.releaseName).toBe(failed?.data.releaseUrl)
            expect(failed?.data.fans.length).toBeGreaterThan(0)
            expect(hydrated.find(item => !item.error)?.data.tracks).toMatchObject(scrapedBandcampAlbum.tracks)
        },
    )

    it('imports no releases from a fan notification without release links', async () => {
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 1, email: { ...fansBoughtMusicEmail, htmlBody: '' } })
        emails$.complete()
        await expect(updates).resolves.toContainEqual({
            phase: 'completed',
            totalProcessed: 1,
            totalImported: 0,
            newlyImported: 0,
        })
        expect(
            await feedRepository.listFeedItems({
                index: 0,
                count: 10,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            }),
        ).toEqual([])
    })

    it('reserves foreground capacity before the database read and releases it after an empty page', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const fetchMock = jest.spyOn(undici, 'fetch').mockImplementation(async () => new Response('OK'))
        let finishRead: (items: []) => void = () => {}
        jest.spyOn(feedRepository, 'listFeedItems').mockImplementationOnce(
            () => new Promise(resolve => (finishRead = resolve)),
        )
        const http = new BandcampHttpClient()
        const realService = new FeedBackendService(
            fromPartial<EmailBackendRepository>({}),
            new BandcampApiBackendService(http),
            feedRepository,
            fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
        )
        try {
            const loaded = realService.loadFeed(0, 5)
            const imported = http.get('https://artist.bandcamp.com/track/imported', { purpose: 'import' })
            await jest.advanceTimersByTimeAsync(1000)
            expect(fetchMock).not.toHaveBeenCalled()
            finishRead([])
            await loaded
            await jest.advanceTimersByTimeAsync(1999)
            expect(fetchMock).not.toHaveBeenCalled()
            await jest.advanceTimersByTimeAsync(1)
            await imported
            expect(fetchMock).toHaveBeenCalledTimes(1)
        } finally {
            jest.useRealTimers()
            jest.restoreAllMocks()
        }
    })

    it('hydrates a cold feed page concurrently without waiting for link previews', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const html = `<title>Preview</title><div data-tralbum='${JSON.stringify({
            current: { title: 'Album', type: 'album', id: 1 },
            trackinfo: [],
        })}'></div>`
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockImplementation(
                () => new Promise(resolve => setTimeout(() => resolve(new Response(html)), 100)),
            )
        try {
            const http = new BandcampHttpClient()
            const realService = new FeedBackendService(
                fromPartial<EmailBackendRepository>({}),
                new BandcampApiBackendService(http),
                feedRepository,
                fromPartial<SettingsBackendService>({ getSettings: () => ({}) }),
            )
            const items = Array.from({ length: 5 }, (_, index) => {
                const url = `https://artist-${index}.bandcamp.com/album/release`
                return {
                    ...fansBoughtMusicFeedItem,
                    id: `release-${index}`,
                    data: { ...fansBoughtMusicFeedItem.data, tralbumUrl: url },
                    source: {
                        ...newReleaseEmail,
                        type: 'EMAIL.BANDCAMP_NEW_RELEASE' as const,
                        releaseUrl: url,
                        releaseType: 'album' as const,
                        links: Array.from(
                            { length: 6 },
                            (_, link) => `https://artist-${index}.bandcamp.com/link-${link}`,
                        ),
                    },
                }
            })
            const hydrated = realService.hydrateFeed(items, false)
            const finished = jest.fn()
            void hydrated.then(finished)
            await jest.advanceTimersByTimeAsync(100)
            expect(finished).toHaveBeenCalledTimes(1)
            await expect(hydrated).resolves.toHaveLength(5)
            for (const item of await hydrated) {
                expect(item.data.links).toHaveLength(6)
            }
            expect(fetchMock).toHaveBeenCalledTimes(5)
            expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/album/'))).toHaveLength(5)
        } finally {
            jest.useRealTimers()
            jest.restoreAllMocks()
        }
    })

    it('runs the export once when the email source is cold', async () => {
        let exports = 0
        loadEmails.mockImplementation(async () =>
            defer(() => {
                exports++
                return of(packet('2026-09-30T08:15:00', 1, 2), packet('2026-10-01T21:40:12', 2, 2))
            }),
        )
        const { updates } = await runImport()

        await expect(updates).resolves.toEqual([
            expect.objectContaining({ phase: 'processing', current: 1 }),
            expect.objectContaining({ phase: 'processing', current: 2 }),
            { phase: 'finishing', current: 0, total: 2 },
            { phase: 'finishing', current: 2, total: 2 },
            expect.objectContaining({ phase: 'completed' }),
        ])
        expect(exports).toBe(1)
    })

    it('reads the whole mailbox on the first import and checkpoints the newest email', async () => {
        const { updates } = await runImport()

        expect(loadEmails).toHaveBeenCalledWith(
            'APPLE_MAIL',
            expect.any(AbortSignal),
            'Bandcamp',
            null,
            expect.any(Function),
        )
        emails$.next(packet('2026-09-30T08:15:00', 1, 3))
        emails$.next(packet('2026-10-01T21:40:12', 2, 3))
        emails$.next(packet('2026-09-12T10:00:00', 3, 3))
        emails$.complete()

        await expect(updates).resolves.toContainEqual(
            expect.objectContaining({ phase: 'completed', totalProcessed: 3 }),
        )
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toEqual(
            new Date('2026-10-01T21:40:12'),
        )
    })

    it('attributes only this pass when a 20-email re-read starts in the same stored second', async () => {
        jest.useFakeTimers({ now: new Date('2026-10-10T12:00:00Z'), doNotFake: ['setImmediate', 'nextTick'] })
        try {
            for (const total of [25, 20]) {
                emails$ = new Subject()
                const measurement = new ImportMeasurements(
                    crypto.randomUUID(),
                    'manual',
                    jest.fn(),
                    jest.fn(),
                )
                const { updates } = await runImport(undefined, measurement)
                for (let current = 1; current <= total; current++)
                    emails$.next({
                        ...releasePacket('2026-10-01T21:40:12', 'https://test.bandcamp.com/album/' + current),
                        current,
                        total,
                    })
                emails$.complete()
                const newlyImported = total === 25 ? 25 : 0
                expect((await updates).at(-1)).toMatchObject({ phase: 'completed', newlyImported })
                expect(measurement.snapshot()).toMatchObject({
                    mode: total === 25 ? 'full' : 'incremental',
                    checkpoint: total === 25 ? 'advanced' : 'unchanged',
                    newlyImported,
                    saved: total,
                })
            }
        } finally {
            jest.useRealTimers()
        }
    })
    it('only reads mail received since a day before the checkpoint', async () => {
        const checkpoint = new Date('2026-10-01T21:40:12')
        await feedRepository.advanceEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp', checkpoint)

        const { updates } = await runImport()
        emails$.complete()
        await updates

        expect(loadEmails).toHaveBeenCalledWith(
            'APPLE_MAIL',
            expect.any(AbortSignal),
            'Bandcamp',
            new Date(checkpoint.getTime() - DAY_MS),
            expect.any(Function),
        )
    })

    it('keeps the checkpoint when nothing new arrived', async () => {
        const checkpoint = new Date('2026-10-01T21:40:12')
        await feedRepository.advanceEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp', checkpoint)

        const { updates } = await runImport()
        emails$.next(packet('2026-09-30T23:00:00'))
        emails$.complete()
        await updates

        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toEqual(
            checkpoint,
        )
    })

    it('never checkpoints past the start of the import', async () => {
        const { updates } = await runImport()

        emails$.next(packet('2099-01-01T00:00:00'))
        emails$.complete()
        await updates

        const checkpoint = await feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')
        expect(checkpoint?.getTime()).toBeLessThanOrEqual(Date.now())
    })

    it('reports and does not checkpoint a cancelled import', async () => {
        const { updates, abortController } = await runImport()

        emails$.next(packet('2026-10-01T21:40:12'))
        abortController.abort()
        // The exporter completes, rather than errors, when it is aborted
        emails$.complete()

        const reported = await updates
        expect(reported.at(-1)).toEqual({ phase: 'cancelled' })
        expect(reported).not.toContainEqual(expect.objectContaining({ phase: 'completed' }))
        expect(reported).not.toContainEqual(expect.objectContaining({ phase: 'finishing' }))
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('does not checkpoint a failed import', async () => {
        const { updates } = await runImport()
        const errorLog = jest.spyOn(console, 'error').mockImplementation()
        const mailError = Object.assign(new Error('Can’t get mailbox "Private purchases". (-1728)'), {
            code: 'APPLE_MAIL_EXPORT_FAILED',
        })

        emails$.next(packet('2026-10-01T21:40:12'))
        emails$.error(mailError)

        await expect(updates).resolves.toContainEqual(
            expect.objectContaining({ phase: 'error', errorMessage: mailError.message }),
        )
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
        expect(errorLog).toHaveBeenCalledWith(
            '[main:feed] feed.import.pipeline.failed',
            expect.objectContaining({ errorCode: 'APPLE_MAIL_EXPORT_FAILED' }),
        )
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain('Private purchases')
        errorLog.mockRestore()
    })

    it('completes with saved successes while retaining the checkpoint after skipped emails', async () => {
        const checkpoint = new Date('2026-09-28T21:40:12')
        await feedRepository.advanceEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp', checkpoint)
        const { updates } = await runImport()

        emails$.next({ current: 1, total: 2, email: null })
        emails$.next(releasePacket('2026-10-01T21:40:12', 'https://test.bandcamp.com/album/first'))
        emails$.complete()

        const reported = await updates
        expect(reported.at(-1)).toEqual({
            phase: 'completed',
            totalProcessed: 2,
            totalImported: 1,
            newlyImported: 1,
            skippedEmails: 1,
        })
        expect(reported).not.toContainEqual(expect.objectContaining({ phase: 'error' }))
        expect(
            await feedRepository.listFeedItems({
                index: 0,
                count: 10,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            }),
        ).toHaveLength(1)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toEqual(
            checkpoint,
        )
    })

    it('retries the uncovered range next time and deduplicates the successes already saved', async () => {
        const first = releasePacket('2026-10-01T21:40:12', 'https://test.bandcamp.com/album/first')
        const recovered = releasePacket('2026-09-29T08:00:00', 'https://test.bandcamp.com/album/recovered')
        const { updates } = await runImport()
        emails$.next(first)
        emails$.next({ current: 2, total: 2, email: null })
        emails$.complete()
        await updates

        emails$ = new Subject()
        const next = await runImport()
        emails$.next(first)
        emails$.next(recovered)
        emails$.complete()

        expect(loadEmails.mock.calls[1]?.[3]).toBeNull()
        await expect(next.updates).resolves.toContainEqual(
            expect.objectContaining({ phase: 'completed', totalProcessed: 2, totalImported: 2 }),
        )
        expect(
            await feedRepository.listFeedItems({
                index: 0,
                count: 10,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            }),
        ).toHaveLength(2)
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toEqual(
            new Date('2026-10-01T21:40:12'),
        )
    })

    it('completes normally and leaves all skipped emails for the next import', async () => {
        const { updates } = await runImport()
        emails$.next({ current: 1, total: 2, email: null })
        emails$.next({ current: 2, total: 2, email: null })
        emails$.complete()

        await expect(updates).resolves.toContainEqual({
            phase: 'completed',
            totalProcessed: 2,
            totalImported: 0,
            newlyImported: 0,
            skippedEmails: 2,
        })
        expect(
            await feedRepository.listFeedItems({
                index: 0,
                count: 10,
                snoozeHours: DEFAULT_FEED_SNOOZE_HOURS,
            }),
        ).toEqual([])
        await expect(feedRepository.getEmailImportCheckpoint('APPLE_MAIL', 'Bandcamp')).resolves.toBeNull()
    })

    it('does not apply one mailbox checkpoint to another mailbox', async () => {
        await feedRepository.advanceEmailImportCheckpoint(
            'APPLE_MAIL',
            'Bandcamp',
            new Date('2026-10-01T21:40:12'),
        )
        mailboxName = 'Releases'

        const { updates } = await runImport()
        emails$.complete()
        await updates

        expect(loadEmails).toHaveBeenCalledWith(
            'APPLE_MAIL',
            expect.any(AbortSignal),
            'Releases',
            null,
            expect.any(Function),
        )
    })
})
