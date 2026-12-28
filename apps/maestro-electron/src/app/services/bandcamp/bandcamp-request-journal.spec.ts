import fs from 'node:fs'
import { mkdtemp, readFile, rm, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BandcampHistory } from './bandcamp-history'
import { Response } from 'undici'
import { requestContext } from './import-measurements'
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
                journal.hydrating(id, `https://test.bandcamp.com/album/${id}`)('rate limited')
            }
        }
        expect(await journal.history.read()).toMatchObject([
            { affected: 4, refused: 6, cooldowns: 2, rateLimited: 0 },
        ])
    })
    it.each(['single', 'album'])(
        'counts the pages hit by a cooldown across a merge into the %s ID',
        async retained => {
            const journal = new BandcampRequestJournal()
            const album = 'https://test.bandcamp.com/album/one'
            const single = 'https://test.bandcamp.com/track/one'
            const late = journal.hydrating('single', single)
            journal.cooldown('feed')
            journal.hydrating('album', album)('rate limited')
            journal.merged(id => ({ id: retained, changed: id === 'single' }))
            journal.admitted('feed', false)
            journal.hydrating(retained, album + '/?from=feed')('rate limited')
            expect(await journal.history.read()).toMatchObject([{ affected: 1, refused: 1 }])
            late('rate limited')
            expect(await journal.history.read()).toMatchObject([{ affected: 2, cooldowns: 1 }])
        },
    )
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

    it('counts the start of a retried chain and an independently retried redirect hop once each', async () => {
        const journal = new BandcampRequestJournal()
        const gate = new BandcampRequestGate().state
        const url = 'https://test.bandcamp.com/track/first'
        requestContext.run({ retry: 1 }, () => {
            const chain = { purpose: 'import', chainId: 2, queuedAt: Date.now() } as const
            journal.start({ ...chain, url, hop: 0 }, gate)
            journal.start({ ...chain, url: url + '-next', hop: 1 }, gate)
            journal.start({ ...chain, url: url + '-next', hop: 1, retry: 1 }, gate)
        })
        const { data } = await journal.view(gate, null)
        expect(data?.requests.map(row => row.retry)).toEqual([1, 0, 1])
        expect(data?.history).toMatchObject([{ starts: 3, retries: 2 }])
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
        await journal.history.close()
        const text = await readFile(path, 'utf8')
        expect(text).not.toMatch(/secret|https|urlId|chainId/)
        await appendFile(path, '{"v":1,"private":"never"}\n')
        const interrupted = join(directory, '.bandcamp-pending-v1')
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
        await restarted.history.flush()
        const expired = await restarted.view(gate.state, view.revision)
        expect(expired.data?.history).toEqual([])
        expect(expired.data?.updateIntervals).toBe(false)
        expect(await readFile(path, 'utf8')).toBe('')
        await restarted.history.close()
    } finally {
        clock.mockRestore()
        await rm(directory, { force: true, recursive: true })
    }
})

it('drains queued writes before yielding ownership and keeps a second launch in memory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bandcamp-owner-'))
    const primary = new BandcampHistory(directory)
    const rename = fs.promises.rename
    const blocked = () => {
        let signal = () => undefined as void
        const promise = new Promise<void>(resolve => {
            signal = resolve
        })
        return { signal, promise }
    }
    const waiting = blocked(),
        resume = blocked(),
        final = blocked(),
        commit = blocked()
    const move = jest
        .spyOn(fs.promises, 'rename')
        .mockImplementationOnce(async (a, b) => {
            waiting.signal()
            await resume.promise
            await rename(a, b)
        })
        .mockImplementationOnce(async (a, b) => {
            final.signal()
            await commit.promise
            await rename(a, b)
        })
    try {
        primary.increment('feed', 'starts')
        const first = primary.flush()
        await waiting.promise
        const another = new BandcampHistory(directory)
        another.increment('feed', 'starts', 20)
        await another.close()
        expect(another.gap).toBe(true)
        expect(await another.read()).toMatchObject([{ starts: 20 }])
        primary.increment('feed', 'starts')
        const scheduled = primary.flush()
        let closed = false
        const quit = primary.close().then(() => {
            closed = true
        })
        resume.signal()
        await final.promise
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(closed).toBe(false)
        primary.increment('feed', 'finished')
        commit.signal()
        await Promise.all([first, scheduled, quit])
        expect(await fs.promises.readdir(directory)).not.toContain('.bandcamp-pending-v1')
        expect(JSON.parse(await readFile(join(directory, 'bandcamp.jsonl'), 'utf8'))).toMatchObject({
            starts: 2,
            finished: 1,
        })
    } finally {
        resume.signal()
        commit.signal()
        move.mockRestore()
        await primary.close()
        await rm(directory, { force: true, recursive: true })
    }
})

it('elects a single writer on simultaneous launch and flags an abandoned replacement on restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bandcamp-owner-'))
    const writers = Array.from({ length: 3 }, () => new BandcampHistory(directory))
    try {
        await Promise.all(writers.map(w => w.read()))
        expect(writers.filter(w => !w.gap)).toHaveLength(1)
        writers.forEach(w => w.increment('feed', 'starts'))
        await Promise.all(writers.map(w => w.close()))
        await appendFile(join(directory, '.bandcamp-pending-v1'), 'unfinished')
        const restarted = new BandcampHistory(directory)
        try {
            expect(await restarted.read()).toMatchObject([{ starts: 1 }])
            expect(restarted.gap).toBe(true)
        } finally {
            await restarted.close()
        }
    } finally {
        await Promise.all(writers.map(w => w.close()))
        await rm(directory, { force: true, recursive: true })
    }
})
it('stops draining after a failed final replacement', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bandcamp-failure-'))
    const history = new BandcampHistory(directory)
    const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'))
    try {
        history.increment('import', 'admissions')
        await history.close()
        expect(history.gap).toBe(true)
        expect(rename).toHaveBeenCalledTimes(1)
        const restarted = new BandcampHistory(directory)
        try {
            expect(await restarted.read()).toEqual([])
            expect(restarted.gap).toBe(true)
            restarted.increment('import', 'admissions')
        } finally {
            await restarted.close()
        }
        expect(JSON.parse(await readFile(join(directory, 'bandcamp.jsonl'), 'utf8'))).toMatchObject({
            admissions: 1,
        })
    } finally {
        rename.mockRestore()
        await rm(directory, { force: true, recursive: true })
    }
})

it('drains responses that arrive during the last write initiated by quit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bandcamp-quit-'))
    const history = new BandcampHistory(directory)
    const rename = fs.promises.rename
    const move = jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (a, b) => {
        history.increment('import', 'responses')
        await rename(a, b)
    })
    try {
        history.increment('import', 'starts')
        await history.close()
        expect(JSON.parse(await readFile(join(directory, 'bandcamp.jsonl'), 'utf8'))).toMatchObject({
            starts: 1,
            responses: 1,
        })
    } finally {
        move.mockRestore()
        await rm(directory, { force: true, recursive: true })
    }
})
