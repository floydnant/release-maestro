import { mkdtemp, readFile, rm, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BandcampHistory } from './bandcamp-history'
import { Response } from 'undici'
import { BandcampRequestGate } from './bandcamp-request-gate'
import { BandcampRequestJournal } from './bandcamp-request-journal'

describe(BandcampRequestJournal.name, () => {
    beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }))
    afterEach(() => jest.useRealTimers())

    it('counts each affected release once per cooldown, separately from refusals', async () => {
        const journal = new BandcampRequestJournal()
        for (let i = 0; i < 2; i++) {
            journal.cooldown('feed')
            for (const id of ['one', 'one', 'two']) {
                journal.admitted('feed', false)
                journal.hydration(id, 'rate limited')
            }
        }
        expect(await journal.history.read()).toMatchObject([
            { affected: 4, refused: 6, cooldowns: 2, rateLimited: 0 },
        ])
    })
    it('only resends stable history when rows change or the viewer reconnects', async () => {
        const journal = new BandcampRequestJournal()
        const gate = new BandcampRequestGate().state
        const run = journal.begin(randomUUID(), 'manual', jest.fn())
        run.progress({ phase: 'cancelled' }, 'manual')
        journal.complete(run)
        journal.admitted('import', true)
        const first = await journal.view(gate, null)
        expect(first.data?.history).toHaveLength(2)
        journal.admitted('import', true)
        const next = await journal.view(gate, first.revision)
        expect(next.data?.updateIntervals).toBe(true)
        expect(next.data?.history).toMatchObject([{ admissions: 2 }])
        journal.admitted('feed', true)
        expect((await journal.view(gate, next.revision)).data?.history).toHaveLength(3)
        expect((await journal.view(gate, null)).data?.history).toHaveLength(3)
    })
    it('measures windows by purpose even after detailed entries are evicted', async () => {
        const journal = new BandcampRequestJournal()
        const gate = new BandcampRequestGate()
        for (let index = 0; index < 1005; index++) {
            const entry = journal.start(
                {
                    url: 'https://test.bandcamp.com/track/first',
                    purpose: 'import',
                    queuedAt: Date.now(),
                    chainId: 1,
                    hop: 0,
                },
                gate.state,
            )
            journal.response(entry, new Response('OK'))
            journal.finish(entry)
        }
        await jest.advanceTimersByTimeAsync(61_000)
        const entry = journal.start(
            {
                url: 'https://test.bandcamp.com/album/second',
                purpose: 'feed',
                queuedAt: Date.now() - 200,
                chainId: 1,
                hop: 0,
            },
            gate.state,
        )
        journal.response(entry, new Response(null, { status: 429, headers: { 'Retry-After': '30' } }), 30000)
        journal.finish(entry)
        const { data, evicted } = await journal.view(gate.state, null)
        expect(data?.requests).toHaveLength(1000)
        expect(evicted).toBe(6)
        expect(data?.requests.at(-1)).toMatchObject({ queueWaitMs: 200, status: 429, retryAfterMs: 30000 })
        expect(data?.history).toMatchObject([
            { purpose: 'import', starts: 1005, rateLimited: 0 },
            { purpose: 'feed', starts: 1, rateLimited: 1 },
        ])
    })

    it('records redirect destinations without retaining cookies, credentials or tracking values', async () => {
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
        journal.redirect(entry, 'https://artist.example/album/second?token=secret')
        expect(entry).toMatchObject({
            url: 'https://test.bandcamp.com/track/first',
            redirectTo: 'https://artist.example/album/second',
            host: 'Bandcamp',
        })
        expect(
            JSON.stringify((await journal.view(new BandcampRequestGate().state, null)).data?.requests),
        ).not.toMatch(/secret|private|token|cookies|session/)
    })
})

it('retains summaries and aggregates independently, rejects private fields, then expires them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bandcamp-history-'))
    const path = join(directory, 'bandcamp.jsonl')
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1700000000000)
    try {
        const journal = new BandcampRequestJournal(new BandcampHistory(directory))
        const run = journal.begin(randomUUID(), 'manual', jest.fn())
        const gate = new BandcampRequestGate()
        const entry = journal.start(
            {
                url: 'https://test.bandcamp.com/track/secret',
                purpose: 'feed',
                chainId: 3,
                hop: 0,
                queuedAt: Date.now(),
            },
            gate.state,
        )
        journal.response(entry, new Response(null, { status: 429 }))
        journal.finish(entry)
        run.progress({ phase: 'cancelled' }, 'manual')
        journal.complete(run)
        await journal.history.flush()
        const text = await readFile(path, 'utf8')
        expect(text).not.toMatch(/secret|https|urlId|chainId/)
        await appendFile(path, '{"v":1,"private":"never"}\n')
        const interrupted = join(directory, '.traffic-' + randomUUID())
        const other = join(directory, '.traffic-other')
        await appendFile(interrupted, text)
        await appendFile(other, 'unrelated')
        const restarted = new BandcampRequestJournal(new BandcampHistory(directory))
        const view = await restarted.view(gate.state, null)
        expect(view.gap).toBe(true)
        await expect(readFile(interrupted)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(other, 'utf8')).toBe('unrelated')
        expect(view.data?.history).toMatchObject([{ outcome: 'cancelled' }, { starts: 1, rateLimited: 1 }])
        expect(view.data?.requests).toEqual([])
        clock.mockReturnValue(1700000000000 + 30 * 86400000)
        expect(await restarted.history.read()).toEqual([])
        await restarted.history.flush()
        expect(await readFile(path, 'utf8')).toBe('')
    } finally {
        clock.mockRestore()
        await rm(directory, { force: true, recursive: true })
    }
})
