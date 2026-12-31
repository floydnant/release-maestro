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
    it('persists import and rate-limit counters and drops unrecognized worker codes', () => {
        const counts = {
            missingHtml: 2,
            malformedFallbacks: 1,
            import429LastFiveMinutes: 4,
            feedStartsLastMinute: 9,
            cacheHits: 3,
        }
        const sample = diagnosticEntry('warn', 'feed', 'feed.import.grouping', {
            ...counts,
            errorCode: 'private',
        })
        const record = localRecord(sample, 'main', session, 1, '1.2.3')
        expect(readRecord(JSON.stringify(record))?.fields).toEqual(counts)
    })
    it('reads revisions on new records and omits them on earlier builds', () => {
        const revision = 'a'.repeat(40)
        const record = { ...event(1), revision }
        expect(readRecord(JSON.stringify(record))).toEqual(record)
        expect(toLogRecord(record).Resource['vcs.ref.head.revision']).toBe(revision)
        expect(readRecord(JSON.stringify({ ...record, revision: 'private' }))).toBeUndefined()
        expect(readRecord(JSON.stringify(event(1)))).toEqual(
            expect.not.objectContaining({ revision: expect.anything() }),
        )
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
        expect(log.mock.calls[2]?.[0].fields).toEqual({
            window: 'main',
            category: 'angular',
            errorCode: 'NG0913',
            repeated: 1,
        })
        win.webContents.emit('console-message', {
            level: 'error',
            message: '[angular] angular.unhandled-error [object Object] Error: private',
        })
        win.webContents.emit('console-message', { level: 'error', message: 'private' })
        expect(log.mock.calls[3]?.[0].fields).toEqual({
            window: 'main',
            category: 'other',
            messageRedacted: true,
            repeated: 0,
        })
        win.emit('closed')
        expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally {
        jest.useRealTimers()
        log.mockRestore()
    }
})
