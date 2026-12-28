import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { diagnosticEntry } from '@release-maestro/core'
import { DiagnosticFiles } from './diagnostic-files'
import { releaseIdentity } from './identity'
import { localRecord, readRecord, toLogRecord } from './records'

const session = randomUUID()
const event = (seq: number) =>
    localRecord(diagnosticEntry('info', 'app', 'app.start'), 'main', session, seq, '1.2.3')
describe('diagnostic files', () => {
    let directory: string, current: string, backup: string, files: DiagnosticFiles
    const start = () =>
        new DiagnosticFiles(directory, dropped => ({
            ...event(99999),
            event: 'diagnostics.lost',
            fields: { dropped },
        }))
    beforeEach(() => {
        directory = fs.mkdtempSync(join(tmpdir(), 'maestro-logging-'))
        current = join(directory, 'main.log')
        backup = join(directory, 'main.old.log')
    })
    afterEach(() => {
        jest.restoreAllMocks()
        fs.rmSync(directory, { recursive: true, force: true })
    })
    it('repairs interrupted records on restart and restricts both files', async () => {
        for (const path of [current, backup]) fs.writeFileSync(path, '{"partial"', { mode: 0o644 })
        files = start()
        files.enqueue(event(1))
        await files.flush()
        const lines = fs.readFileSync(current, 'utf8').trim().split('\n')
        expect(lines.map(readRecord)).toEqual([undefined, expect.objectContaining({ seq: 1 })])
        if (process.platform !== 'win32')
            for (const path of [current, backup]) expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    })
    it('isolates a peer’s interrupted write from the next successful local append', async () => {
        files = start()
        files.enqueue(event(1))
        await files.flush()
        fs.appendFileSync(current, '{"partial"')
        files.enqueue(event(2))
        await files.flush()
        fs.appendFileSync(current, JSON.stringify(event(3)) + '\n')
        files.enqueue(event(4))
        await files.flush()
        const rows = fs.readFileSync(current, 'utf8').trim().split('\n')
        expect(rows.map(line => readRecord(line)?.seq)).toEqual([1, undefined, 2, 3, 4])
    })
    it.each(['missing', 'interrupted'])(
        'preserves a batch if a peer rotates before open and the new file is %s',
        async state => {
            files = start()
            await files.flush()
            fs.writeFileSync(current, JSON.stringify(event(1)) + '\n')
            const open = fs.promises.open
            jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (path, flags, mode) => {
                fs.renameSync(current, backup)
                if (state === 'interrupted') fs.writeFileSync(current, '{"partial"', { mode: 0o600 })
                return open(path, flags, mode)
            })
            files.enqueue(event(2))
            await files.flush()
            expect(files.dropped).toBe(0)
            expect(readRecord(fs.readFileSync(backup, 'utf8').trim())?.seq).toBe(1)
            const lines = fs.readFileSync(current, 'utf8').trim().split('\n')
            expect(lines.map(line => readRecord(line)?.seq)).toEqual(
                state === 'interrupted' ? [undefined, 2] : [2],
            )
        },
    )
    it('detects an interrupted replacement with exactly the previous byte length', async () => {
        files = start()
        files.enqueue(event(1))
        await files.flush()
        fs.renameSync(current, backup)
        fs.writeFileSync(current, '{"partial"'.padEnd(fs.statSync(backup).size), { mode: 0o600 })
        files.enqueue(event(2))
        await files.flush()
        const lines = fs.readFileSync(current, 'utf8').trim().split('\n')
        expect(lines.map(line => readRecord(line)?.seq)).toEqual([undefined, 2])
    })
    it('rotates on a record boundary and bounds queued writes through a burst', async () => {
        fs.writeFileSync(current, ' '.repeat(5 * 1024 * 1024) + '\n')
        files = start()
        for (let i = 1; i <= 10000; i++) files.enqueue(event(i))
        await files.flush()
        expect(fs.existsSync(backup)).toBe(true)
        const lines = fs.readFileSync(current, 'utf8').trim().split('\n').map(readRecord)
        expect(lines.length).toBeLessThan(2000)
        expect(lines.at(-1)).toMatchObject({
            event: 'diagnostics.lost',
            fields: { dropped: 10001 - lines.length },
        })
        expect(files.dropped).toBe(0)
    })
    it('repairs an interrupted tail only once when two launches both observe it', async () => {
        fs.writeFileSync(current, JSON.stringify(event(1)))
        files = start()
        const peer = start()
        await Promise.all([files.flush(), peer.flush()])
        const open = fs.promises.open
        jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (path, flags, mode) => {
            const file = await open(path, flags, mode)
            const stat = await file.stat()
            peer.enqueue(event(2))
            await peer.flush()
            jest.spyOn(file, 'stat').mockResolvedValueOnce(stat)
            return file
        })
        files.enqueue(event(3))
        await files.flush()
        const lines = fs.readFileSync(current, 'utf8').trim().split('\n')
        expect(lines.map(line => readRecord(line)?.seq)).toEqual([1, 2, 3])
    })
    it('finishes a complete event missing its newline when the first batch rotates on restart', async () => {
        const last = JSON.stringify(event(1))
        fs.writeFileSync(current, '\n'.repeat(5 * 1024 * 1024 - Buffer.byteLength(last) - 1) + last)
        files = start()
        files.enqueue(event(2))
        await files.flush()
        expect(fs.readFileSync(backup, 'utf8').endsWith(last + '\n')).toBe(true)
        expect(readRecord(fs.readFileSync(current, 'utf8').trim())?.seq).toBe(2)
    })
    it('preserves the full backup when two launches both see a full active file', async () => {
        const full = ' '.repeat(5 * 1024 * 1024) + '\n'
        fs.writeFileSync(current, full)
        files = start()
        const peer = start()
        await Promise.all([files.flush(), peer.flush()])
        const original = fs.promises.lstat
        jest.spyOn(fs.promises, 'lstat').mockImplementationOnce(async path => {
            const stat = await original(path)
            peer.enqueue(event(1))
            await peer.flush()
            return stat
        })
        files.enqueue(event(2))
        await files.flush()
        expect(fs.readFileSync(backup, 'utf8')).toBe(full)
        expect(
            fs
                .readFileSync(current, 'utf8')
                .trim()
                .split('\n')
                .map(line => readRecord(line)?.seq),
        ).toEqual([1, 2])
    })
    it('resumes across rotation, detects expiry, and never replays a committed page', async () => {
        files = start()
        files.enqueue(event(1))
        await files.flush()
        const first = await files.read(null)
        expect(first.records.map(r => r.seq)).toEqual([1])
        expect((await files.read(first.cursor)).records).toHaveLength(0)
        const rotate = async (seq: number) => {
            fs.truncateSync(current, 5 * 1024 * 1024)
            files.enqueue(event(seq))
            await files.flush()
        }
        await rotate(2)
        let page = await files.read(first.cursor)
        const records = [...page.records]
        while (page.more) {
            page = await files.read(page.cursor)
            records.push(...page.records)
        }
        expect(records.map(r => r.seq)).toEqual([2])
        await rotate(3)
        expect(await files.read(first.cursor)).toMatchObject({ gap: true, reset: true })
    })
    it('follows another launch through an append, a rename, and expiry between pulls', async () => {
        files = start()
        let page = await files.read(null)
        const append = (seq: number) => fs.appendFileSync(current, JSON.stringify(event(seq)) + '\n')
        append(1)
        page = await files.read(page.cursor)
        expect(page.records.map(row => row.seq)).toEqual([1])
        append(2)
        fs.renameSync(current, backup)
        append(3)
        append(4)
        const seen: number[] = []
        do {
            page = await files.read(page.cursor)
            expect(page.gap).toBe(false)
            seen.push(...page.records.map(row => row.seq))
        } while (page.more)
        expect(seen).toEqual([2, 3, 4])
        fs.renameSync(current, backup)
        append(5)
        fs.renameSync(current, backup)
        append(6)
        expect(await files.read(page.cursor)).toMatchObject({ reset: true, gap: true })
    })
    it('keeps an unfinished peer append through idle pulls and backfill', async () => {
        fs.writeFileSync(backup, JSON.stringify(event(1)) + '\n')
        fs.writeFileSync(current, JSON.stringify(event(2)) + '\n')
        files = start()
        let page = await files.read(null)
        const line = JSON.stringify(event(4)) + '\n'
        fs.appendFileSync(current, JSON.stringify(event(3)) + '\n' + line.slice(0, 40))
        page = await files.read(page.cursor)
        expect(page.records.map(row => row.seq)).toEqual([3])
        page = await files.read(page.cursor)
        expect(page.records.map(row => row.seq)).toEqual([1])
        expect(page).toMatchObject({ gap: false, more: false, older: true })
        page = await files.read(page.cursor)
        expect(page).toMatchObject({ gap: false, more: false, records: [] })
        fs.appendFileSync(current, line.slice(40))
        page = await files.read(page.cursor)
        expect(page.records.map(row => row.seq)).toEqual([4])
        expect(page.gap).toBe(false)
    })
    it('retries a read if another launch rotates between inspection and open', async () => {
        fs.writeFileSync(current, JSON.stringify(event(1)) + '\n')
        files = start()
        const initial = await files.read(null)
        fs.appendFileSync(current, JSON.stringify(event(2)) + '\n')
        const open = fs.promises.open
        jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (path, flags) => {
            fs.renameSync(current, backup)
            return open(path, flags)
        })
        const page = await files.read(initial.cursor)
        expect(page.records.map(row => row.seq)).toEqual([2])
        expect(page.gap).toBe(false)
    })
    it('serves a current tail before backfill and interleaves live appends without gaps', async () => {
        const history = Array.from({ length: 1800 }, (_, i) => JSON.stringify(event(i + 1)) + '\n')
        fs.writeFileSync(backup, history.slice(0, 600).join(''))
        fs.writeFileSync(current, history.slice(600).join(''))
        files = start()
        let page = await files.read(null)
        const ids = page.records.map(row => row.seq)
        expect(ids.at(-1)).toBe(1800)
        files.enqueue(event(1801))
        await files.flush()
        page = await files.read(page.cursor)
        expect(page.records.map(row => row.seq)).toEqual([1801])
        while (page.more) {
            page = await files.read(page.cursor)
            expect(page.older).toBe(true)
            expect(page.gap).toBe(false)
            ids.unshift(...page.records.map(row => row.seq))
        }
        expect(ids).toEqual(history.map((_, i) => i + 1))
    })
    it('reports an unread backup overtaken by rotation during backfill', async () => {
        fs.writeFileSync(backup, JSON.stringify(event(1)) + '\n')
        const line = JSON.stringify(event(2)) + '\n'
        fs.writeFileSync(current, line.repeat(Math.floor((5 * 1024 * 1024) / line.length)))
        files = start()
        let page = await files.read(null)
        files.enqueue(event(3))
        files.enqueue(event(4))
        await files.flush()
        let gap = false
        while (page.more) {
            page = await files.read(page.cursor)
            gap ||= page.gap
        }
        expect(gap).toBe(true)
    })
    it('restarts a frozen snapshot across rotation and flags an unavailable backup', async () => {
        fs.writeFileSync(backup, JSON.stringify(event(1)) + '\n')
        const line = JSON.stringify(event(2)) + '\n'
        fs.writeFileSync(current, line.repeat(Math.floor((5 * 1024 * 1024) / line.length)))
        files = start()
        await files.flush()
        const open = fs.promises.open
        jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (path, flags) => {
            fs.renameSync(current, backup)
            fs.writeFileSync(current, [event(3), event(4)].map(row => JSON.stringify(row) + '\n').join(''))
            return open(path, flags)
        })
        const { buffers, gap, advanced } = await files.snapshot()
        expect(advanced).toBe(true)
        expect(gap).toBe(false)
        expect(buffers[0]?.toString().startsWith(line)).toBe(true)
        expect(
            buffers[1]
                ?.toString()
                .trim()
                .split('\n')
                .map(s => readRecord(s)?.seq),
        ).toEqual([3, 4])
        fs.unlinkSync(backup)
        fs.mkdirSync(backup)
        expect(await files.snapshot()).toMatchObject({ gap: true })
    })
    it('keeps the original byte bound and reports another launch appending during preview', async () => {
        const first = JSON.stringify(event(1)) + '\n'
        fs.writeFileSync(current, first)
        files = start()
        await files.flush()
        const open = fs.promises.open
        jest.spyOn(fs.promises, 'open').mockImplementationOnce(async (path, flags) => {
            fs.appendFileSync(current, JSON.stringify(event(2)) + '\n')
            return open(path, flags)
        })
        const { buffers, advanced, gap } = await files.snapshot()
        expect(buffers[1]?.toString()).toBe(first)
        expect(advanced).toBe(true)
        expect(gap).toBe(false)
    })
    it('recovers valid history before a damaged oversized line', async () => {
        fs.writeFileSync(
            current,
            [JSON.stringify(event(1)), 'x'.repeat(100 * 1024), JSON.stringify(event(2)), ''].join('\n'),
        )
        files = start()
        let page = await files.read(null)
        const rows = [...page.records]
        let gap = page.gap
        while (page.more) {
            page = await files.read(page.cursor)
            rows.unshift(...page.records)
            gap ||= page.gap
        }
        expect(rows.map(r => r.seq)).toEqual([1, 2])
        expect(gap).toBe(true)
    })
    it('keeps the active log readable after a concurrent rename fails', async () => {
        fs.writeFileSync(current, ' '.repeat(5 * 1024 * 1024) + '\n' + JSON.stringify(event(1)) + '\n')
        files = start()
        await files.read(null)
        const { deferred } = await import('../../test/fixtures/deferred.fixture')
        const started = deferred()
        const finish = deferred()
        jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
            started.resolve()
            await finish.promise
            throw new Error('Locked')
        })
        files.enqueue(event(2))
        const flush = files.flush()
        await started.promise
        const page = files.read(null)
        await Promise.resolve()
        finish.resolve()
        await flush
        expect((await page).records.map(row => row.seq)).toEqual([1])
    })
    it('recovers after a locked destination without overwriting the old backup', async () => {
        fs.mkdirSync(backup)
        files = start()
        files.enqueue(event(1))
        await files.flush()
        expect(files.dropped).toBeGreaterThan(0)
        fs.rmdirSync(backup)
        files.enqueue(event(2))
        await files.flush()
        expect(fs.readFileSync(current, 'utf8')).toContain('diagnostics.lost')
        files.finalWrite(event(3))
        expect(readRecord(fs.readFileSync(current, 'utf8').trim().split('\n').at(-1) ?? '')?.seq).toBe(3)
    })
    it('retains startup failures and resumes after a monitor callback without replaying pending entries', async () => {
        files = start()
        files.enqueue(event(1))
        files.finalWrite(event(2))
        files.finalWrite(event(3))
        files.enqueue(event(4))
        await files.flush()
        expect(
            fs
                .readFileSync(current, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map(line => readRecord(line)?.seq),
        ).toEqual([1, 2, 3, 4])
    })
    it('shares one complete private key across simultaneous first launches', async () => {
        const launches = await Promise.all(Array.from({ length: 16 }, () => releaseIdentity(directory)))
        const url = 'https://artist.bandcamp.com/track/test'
        const id = (await releaseIdentity(directory))(url)
        expect(id).toBeDefined()
        expect(launches.map(identify => identify(url))).toEqual(Array(launches.length).fill(id))
        expect(fs.readdirSync(directory)).toEqual(['release-identity.key'])
    })
    it('cleans up the pending key if publication is unsupported', async () => {
        jest.spyOn(fs.promises, 'link').mockRejectedValueOnce(
            Object.assign(new Error('Unsupported'), { code: 'ENOTSUP' }),
        )
        await expect(releaseIdentity(directory)).rejects.toMatchObject({ code: 'ENOTSUP' })
        expect(fs.readdirSync(directory)).toEqual([])
    })
    it('never replaces an invalid existing installation key', async () => {
        const path = join(directory, 'release-identity.key')
        fs.writeFileSync(path, 'invalid', { mode: 0o600 })
        await expect(releaseIdentity(directory)).rejects.toThrow('Invalid diagnostic key')
        expect(fs.readFileSync(path, 'utf8')).toBe('invalid')
    })
    it('uses the same key on restart, scoped to this installation and normalized release address', async () => {
        const identify = await releaseIdentity(directory)
        const id = identify('https://artist.bandcamp.com/track/test')
        expect(id).toMatch(/^[a-f0-9]{32}$/)
        expect(
            (await releaseIdentity(directory))(
                'http://name:pw@artist.bandcamp.com/track/test/?token=private#x',
            ),
        ).toBe(id)
        expect(identify('https://artist.bandcamp.com/album/test')).not.toBe(id)
        expect(identify('https://other.invalid/track/test')).not.toBe(id)
        expect(identify('https://other.invalid/settings')).toBeUndefined()
        expect(
            (await releaseIdentity(join(directory, 'other')))('https://artist.bandcamp.com/track/test'),
        ).not.toBe(id)
    })
    it.each([
        ['main', 'info', 9],
        ['renderer', 'warn', 13],
        ['worker', 'error', 17],
    ] as const)('maps %s events without invented trace context', (source, level, severity) => {
        const id = randomUUID()
        const input = diagnosticEntry(
            level,
            'feed',
            'feed.retry',
            { importId: id, attempt: 1 },
            undefined,
            10,
        )
        const record = localRecord(input, source, session, 1, '1.2.3', 42)
        expect(toLogRecord(record)).toEqual({
            Timestamp: 10000000n,
            ObservedTimestamp: 42000000n,
            SeverityNumber: severity,
            SeverityText: level.toUpperCase(),
            EventName: 'feed.retry',
            InstrumentationScope: { name: 'feed' },
            Resource: { 'service.name': 'release-maestro', 'service.version': '1.2.3' },
            Attributes: { source, sessionId: session, seq: 1, v: 1, importId: id, attempt: 1 },
        })
    })
})

it('groups console bursts by severity and category without keeping message text', async () => {
    const { EventEmitter } = await import('node:events')
    const { fromPartial } = await import('@total-typescript/shoehorn')
    const { observeWindow } = await import('./window-events')
    const logger = await import('./logger')
    const log = jest.spyOn(logger, 'writeDiagnosticEntry').mockImplementation()
    const win = Object.assign(new EventEmitter(), { webContents: new EventEmitter() })
    jest.useFakeTimers()
    try {
        observeWindow(fromPartial(win))
        for (const level of ['warning', 'warning', 'error']) {
            win.webContents.emit('console-message', { level, message: 'NG0913: private' })
        }
        win.webContents.emit('console-message', { level: 'warning', message: '[feed] feed.retry' })
        expect(log).toHaveBeenCalledTimes(2)
        jest.advanceTimersByTime(5000)
        expect(log.mock.calls[2]?.[0].fields).toEqual({ window: 'main', category: 'angular', repeated: 1 })
        expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
        jest.useRealTimers()
        log.mockRestore()
    }
})
