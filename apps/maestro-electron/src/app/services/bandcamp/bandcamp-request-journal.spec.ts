import { Response } from 'undici'
import { BandcampRequestGate } from './bandcamp-request-gate'
import { BandcampRequestJournal } from './bandcamp-request-journal'

describe(BandcampRequestJournal.name, () => {
    beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }))
    afterEach(() => {
        jest.restoreAllMocks()
        jest.useRealTimers()
    })

    it('counts HTTP starts across purposes without collecting request details by default', async () => {
        jest.replaceProperty(process, 'env', { ...process.env, RELEASE_MAESTRO_BANDCAMP_DIAGNOSTICS: '0' })
        const journal = new BandcampRequestJournal()
        const gate = new BandcampRequestGate()
        const request = {
            url: 'https://test.bandcamp.com/track/first',
            queuedAt: Date.now(),
            chainId: 1,
            hop: 0,
        }
        expect(journal.start({ ...request, purpose: 'import' }, gate.state)).toBeNull()
        journal.rateLimited('import')
        journal.cacheHit()
        await jest.advanceTimersByTimeAsync(61_000)
        journal.start({ ...request, purpose: 'feed' }, gate.state)
        journal.start({ ...request, purpose: 'preview' }, gate.state)
        journal.rateLimited('preview')
        expect(journal.traffic(gate.state)).toMatchObject({
            startsLastMinute: 2,
            startsLastFiveMinutes: 3,
            feedStartsLastMinute: 1,
            importStartsLastMinute: 0,
            importStartsLastFiveMinutes: 1,
            previewStartsLastFiveMinutes: 1,
            import429LastMinute: 0,
            import429LastFiveMinutes: 1,
            preview429LastMinute: 1,
            feed429LastFiveMinutes: 0,
            cacheHits: 1,
        })
        await jest.advanceTimersByTimeAsync(300_000)
        expect(journal.traffic(gate.state)).toMatchObject({
            startsLastMinute: 0,
            startsLastFiveMinutes: 0,
            preview429LastFiveMinutes: 0,
            cacheHits: 1,
        })
    })

    it('traces redirects and cookie names only on opt-in without credentials or tracking values', () => {
        jest.replaceProperty(process, 'env', { ...process.env, RELEASE_MAESTRO_BANDCAMP_DIAGNOSTICS: '1' })
        const info = jest.spyOn(console, 'info').mockImplementation()
        const journal = new BandcampRequestJournal()
        const entry = journal.start(
            {
                url: 'https://test.bandcamp.com/track/first?token=secret#private',
                purpose: 'feed',
                queuedAt: Date.now(),
                chainId: 1,
                hop: 0,
            },
            new BandcampRequestGate().state,
        )
        if (!entry) throw new Error('Expected an opt-in trace')
        journal.response(
            entry,
            new Response(null, {
                status: 302,
                headers: {
                    Location: 'https://artist.example/album/second?token=secret',
                    'Set-Cookie': 'session=private; Domain=.bandcamp.com; Secure',
                },
            }),
        )
        journal.finish(entry)
        expect(info).toHaveBeenCalledWith('[Bandcamp request]', expect.any(String))
        expect(JSON.parse(info.mock.calls[0]?.[1])).toMatchObject({
            url: 'https://test.bandcamp.com/track/first',
            redirectTo: 'https://artist.example/album/second',
            cookies: [{ name: 'session', domain: '.bandcamp.com' }],
        })
        expect(JSON.stringify(info.mock.calls)).not.toMatch(/secret|private|token/)
    })
})
