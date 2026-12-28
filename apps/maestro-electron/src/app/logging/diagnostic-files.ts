import { appendFileSync, mkdirSync, lstatSync, chmodSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { readRecord } from './records'
import type { DiagnosticRecord, LogCursor, LogPage } from '@release-maestro/core'

const MAX_PENDING = 256 * 1024
const FILE_LIMIT = 5 * 1024 * 1024

async function inspect(path: string) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
    })
    if (!stat) return 0
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid diagnostic file')
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) await chmod(path, 0o600)
    return stat.size
}

// Keep the lock file empty. SQLite releases the OS lock on close or process
// death. No process holds it during startup, ordinary appends or a fatal write.
async function rotationLock(path: string) {
    if (await inspect(path)) throw new Error('Invalid diagnostic lock')
    const { default: Database } = await import('better-sqlite3')
    for (let attempt = 0; ; attempt++) {
        const lock = new Database(path, { timeout: 0 })
        try {
            lock.pragma('journal_mode = MEMORY')
            lock.exec('BEGIN IMMEDIATE')
            return lock
        } catch (error) {
            lock.close()
            if (!(error instanceof Database.SqliteError) || error.code !== 'SQLITE_BUSY' || attempt >= 5)
                throw error
            await delay(10)
        }
    }
}

interface FileStamp {
    id?: string
    size: number
    unavailable?: boolean
}
interface FilePair {
    current: FileStamp
    backup: FileStamp
}
interface LogView extends FilePair {
    generation: number
    revision: number
}

// Only a reader needs the identity of both files. A second app launch can
// append or rotate without notifying this process.
async function stamp(path: string): Promise<FileStamp> {
    try {
        const stat = await lstat(path, { bigint: true })
        if (!stat.isFile() || stat.nlink !== 1n) return { size: 0, unavailable: true }
        return { id: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, size: Number(stat.size) }
    } catch (error) {
        return { size: 0, unavailable: (error as NodeJS.ErrnoException).code !== 'ENOENT' }
    }
}

function sameFile(a: FileStamp, b: FileStamp) {
    return a.id === b.id && !!a.unavailable === !!b.unavailable
}

function sameHistory(a: FilePair, b: FilePair) {
    return sameFile(a.backup, b.backup) && a.backup.size === b.backup.size
}

function stillReadable(before: FilePair, after: FilePair) {
    return (
        sameHistory(before, after) &&
        sameFile(before.current, after.current) &&
        after.current.size >= before.current.size
    )
}

function follow(previous: LogView | undefined, pair: FilePair): LogView {
    if (!previous) return { ...pair, revision: 1, generation: 0 }
    const { current, backup } = pair
    const { generation, revision } = previous
    if (
        sameHistory(previous, pair) &&
        (!previous.current.id || sameFile(previous.current, current)) &&
        current.size >= previous.current.size
    )
        return { ...pair, generation, revision: revision + Number(current.size !== previous.current.size) }

    // The old offset can follow one rename. A replaced or truncated file,
    // including a late write to the backup, invalidates the cursor.
    const retained =
        previous.current.id && sameFile(previous.current, backup) && backup.size >= previous.current.size
    return { ...pair, generation: generation + (retained ? 1 : 2), revision: revision + 1 }
}

const PAGE_SIZE = 96 * 1024
async function readBytes(path: string, start: number, length: number) {
    const buffer = Buffer.alloc(length)
    if (!length) return buffer
    const file = await open(path, 'r')
    try {
        const { bytesRead } = await file.read(buffer, 0, length, start)
        if (bytesRead !== length) throw new Error('Log changed during read')
        return buffer
    } finally {
        await file.close()
    }
}
function parsePage(bytes: Buffer) {
    const records: DiagnosticRecord[] = []
    let gap = false
    for (const line of bytes.toString('utf8').split('\n')) {
        if (!line) continue
        const record = readRecord(line)
        if (record) records.push(record)
        else gap = true
    }
    return { records, gap }
}

export class DiagnosticFiles {
    private readonly current: string
    private readonly backup: string
    private timer?: ReturnType<typeof setTimeout>
    private pending = ''
    private bytes = 0
    private active?: Promise<void>
    private lost = 0
    private prepared = false
    private observed?: LogView
    private readonly ready: Promise<void>

    constructor(
        private readonly directory: string,
        private readonly lossRecord: (dropped: number) => DiagnosticRecord,
        guide?: string,
    ) {
        this.current = join(directory, 'main.log')
        this.backup = join(directory, 'main.old.log')
        this.ready = this.prepare()
            .then(async () => {
                if (!guide) return
                const path = join(this.directory, 'README.md')
                await inspect(path)
                const content = await readFile(guide)
                if (!(await readFile(path).catch(() => undefined))?.equals(content))
                    await writeFile(path, content, { mode: 0o600 })
            })
            .catch(() => console.warn('Could not prepare the diagnostics folder'))
    }

    private async prepare() {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        await inspect(this.backup)
        await inspect(this.current)
        this.prepared = true
    }

    private async append(batch: string) {
        if (await this.tryAppend(batch, false)) return
        // Re-open under the rotation lock only to repair a missing newline.
        // Another launch may have finished the line or rotated in the meantime.
        const lock = await rotationLock(join(this.directory, '.main-log-rotation.sqlite'))
        try {
            await this.tryAppend(batch, true)
        } finally {
            lock.close()
        }
    }

    private async tryAppend(batch: string, repair: boolean) {
        // A peer may have rotated since inspect, even to a file of the same
        // length. Check the actual tail and append on the same handle.
        const file = await open(this.current, 'a+', 0o600)
        try {
            const stat = await file.stat()
            if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid diagnostic file')
            if (stat.size) {
                const last = Buffer.alloc(1)
                const { bytesRead } = await file.read(last, 0, 1, stat.size - 1)
                if (bytesRead !== 1 || last[0] !== 10) {
                    if (!repair) return false
                    batch = '\n' + batch
                }
            }
            if (batch) await file.appendFile(batch)
            return true
        } finally {
            await file.close()
        }
    }

    private noteLoss(count: number) {
        if (!this.lost) console.warn('Some diagnostic data is unavailable')
        this.lost += count
    }

    enqueue(record: DiagnosticRecord) {
        const line = JSON.stringify(record) + '\n'
        const bytes = Buffer.byteLength(line)
        if (this.bytes + bytes > MAX_PENDING) {
            this.noteLoss(1)
            return
        }
        this.pending += line
        this.bytes += bytes
        if (this.bytes >= 64 * 1024) void this.flush()
        else if (!this.timer && !this.active) this.timer = setTimeout(() => void this.flush(), 100)
    }

    flush(): Promise<void> {
        clearTimeout(this.timer)
        this.timer = undefined
        this.active ??= this.drain().finally(() => {
            this.active = undefined
            if (this.pending) void this.flush()
        })
        return this.active
    }

    private async drain() {
        await this.ready
        while (this.pending) {
            let batch = this.pending
            this.pending = ''
            this.bytes = 0
            const lost = this.lost
            this.lost = 0
            if (lost) batch += JSON.stringify(this.lossRecord(lost)) + '\n'
            try {
                if (!this.prepared) await this.prepare()
                let size = await inspect(this.current)
                if (size && size + Buffer.byteLength(batch) > FILE_LIMIT) {
                    const lock = await rotationLock(join(this.directory, '.main-log-rotation.sqlite'))
                    try {
                        // A peer may have rotated since our first inspection.
                        size = await inspect(this.current)
                        if (size && size + Buffer.byteLength(batch) > FILE_LIMIT) {
                            // The backup will never receive our next batch. Finish
                            // a recoverable final record before readers switch files.
                            await this.tryAppend('', true)
                            await rename(this.current, this.backup)
                        }
                    } finally {
                        lock.close()
                    }
                }
                await this.append(batch)
            } catch {
                this.prepared = false
                this.noteLoss(lost + batch.split('\n').length - 1 - (lost ? 1 : 0))
            }
        }
    }

    /** Electron can continue after an exception. Consume pending bytes once, leave
     * the in-flight batch alone, and allow the ordinary writer to resume. */
    finalWrite(record: DiagnosticRecord) {
        clearTimeout(this.timer)
        this.timer = undefined
        const dropped = this.lost
        const batch =
            this.pending +
            JSON.stringify(record) +
            '\n' +
            (dropped ? JSON.stringify(this.lossRecord(dropped)) + '\n' : '')
        this.pending = ''
        this.bytes = 0
        this.lost = 0
        try {
            mkdirSync(this.directory, { recursive: true, mode: 0o700 })
            const stat = lstatSync(this.current, { throwIfNoEntry: false })
            if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid diagnostic file')
            if (stat && process.platform !== 'win32') chmodSync(this.current, 0o600)
            appendFileSync(this.current, (stat?.size ? '\n' : '') + batch, { mode: 0o600 })
        } catch {
            this.prepared = false
            this.noteLoss(dropped + batch.split('\n').length - 1 - (dropped ? 1 : 0))
        }
    }

    private async pair(): Promise<FilePair> {
        const [current, backup] = await Promise.all([stamp(this.current), stamp(this.backup)])
        return { current, backup }
    }

    /** Freeze byte bounds before parsing. A concurrent rotation invalidates the pair,
     * but ordinary appends can continue while the viewer prepares a report. */
    async snapshot() {
        await this.flush()
        for (let attempt = 0; attempt < 3; attempt++) {
            const before = await this.pair()
            let gap = false
            const read = async (path: string, file: FileStamp) => {
                const start = Math.max(0, file.size - FILE_LIMIT - MAX_PENDING)
                if (start || file.unavailable) gap = true
                try {
                    const bytes = await readBytes(path, start, file.size - start)
                    if (!start) return bytes
                    const delimiter = bytes.indexOf(10)
                    return delimiter < 0 ? Buffer.alloc(0) : bytes.subarray(delimiter + 1)
                } catch {
                    gap = true
                    return Buffer.alloc(0)
                }
            }
            const buffers = await Promise.all([
                read(this.backup, before.backup),
                read(this.current, before.current),
            ])
            const after = await this.pair()
            if (
                sameHistory(before, after) &&
                sameFile(before.current, after.current) &&
                after.current.size >= before.current.size
            ) {
                const advanced = attempt > 0 || after.current.size > before.current.size
                return { buffers, gap, advanced, dropped: this.lost }
            }
        }
        throw new Error('Logs changed during snapshot')
    }

    /** Tail first. The live cursor follows appends while a separate position
     * walks backwards through retained history. Writers never wait on readers. */
    async read(cursor: LogCursor | null): Promise<LogPage> {
        await this.ready
        for (let attempt = 0; attempt < 3; attempt++) {
            const previous = this.observed
            const view = follow(previous, await this.pair())
            if (view.current.unavailable) throw new Error('Logs unavailable')
            const live = cursor?.generation === view.generation && cursor.revision === view.revision
            if (live && !cursor.before)
                return {
                    cursor,
                    records: [],
                    gap: !!view.backup.unavailable,
                    more: false,
                    dropped: this.lost,
                }
            let result: LogPage
            try {
                result = !cursor || live ? await this.older(cursor, view) : await this.newer(cursor, view)
            } catch (error) {
                // A rename between stat and open can also yield a missing or shorter file.
                if (stillReadable(view, await this.pair())) throw error
                continue
            }
            const after = await this.pair()
            if (previous !== this.observed || !stillReadable(view, after)) continue
            this.observed = view
            if (view.backup.unavailable) result.gap = true
            return result
        }
        throw new Error('Logs rotated during every read')
    }

    private async older(cursor: LogCursor | null, view: LogView): Promise<LogPage> {
        const { generation: current, revision } = view
        const generation = cursor?.before?.generation ?? current
        if (cursor && (generation < current - 1 || generation > current))
            return {
                cursor: { ...cursor, before: undefined },
                records: [],
                more: false,
                gap: true,
                dropped: this.lost,
            }
        const path = generation === current ? this.current : this.backup
        const size = generation === current ? view.current.size : view.backup.size
        const end = Math.min(cursor?.before?.end ?? size, size)
        const start = Math.max(0, end - PAGE_SIZE)
        const bytes = await readBytes(path, start, end - start)
        const first = start ? bytes.indexOf(10) + 1 : 0
        const last = bytes.lastIndexOf(10) + 1
        const partial = last < bytes.length && !cursor && bytes.length - last < PAGE_SIZE
        const { records, gap } = parsePage(bytes.subarray(first, last))
        // Even if the oldest delimiter is the only byte ending a damaged
        // overlong line, continue walking backwards to its valid neighbours.
        const olderEnd = start + (first === bytes.length ? 0 : first)
        // Remember the original backup even if we rotate before reaching it.
        const oldest = cursor?.before?.oldest ?? (view.backup.size ? current - 1 : current)
        const before =
            olderEnd && olderEnd < end
                ? { oldest, generation, end: olderEnd }
                : generation > oldest
                  ? { oldest, generation: generation - 1 }
                  : undefined
        const live = cursor ?? {
            generation,
            offset: partial ? start + last : end,
            revision,
        }
        return {
            cursor: { ...live, before },
            older: !!cursor,
            records,
            more: !!before,
            gap:
                gap ||
                (start > 0 && (!first || first === bytes.length)) ||
                (!partial && last < bytes.length) ||
                (cursor?.before?.end ?? 0) > size,
            dropped: this.lost,
        }
    }

    private async newer(cursor: LogCursor, view: LogView): Promise<LogPage> {
        const { generation: current, revision } = view
        let { generation, offset } = cursor
        if (generation < current - 1 || generation > current)
            return { ...(await this.older(null, view)), reset: true, gap: true }
        const path = generation === current ? this.current : this.backup
        const size = generation === current ? view.current.size : view.backup.size
        const truncated = offset > size
        if (truncated) offset = 0
        const bytes = await readBytes(path, offset, Math.min(size - offset, PAGE_SIZE))
        const end = bytes.lastIndexOf(10) + 1
        const { records, gap } = parsePage(bytes.subarray(0, end))
        // A peer may still be appending. Hold a short tail at its first byte
        // until the file grows. Historical pages can continue in the meantime.
        const partial =
            generation === current &&
            offset + bytes.length === size &&
            end < bytes.length &&
            bytes.length - end < PAGE_SIZE
        offset += partial ? end : end || bytes.length
        const caughtUp = (partial || offset >= size) && generation === current
        if (offset >= size && generation < current) {
            generation++
            offset = 0
        }
        return {
            cursor: { ...cursor, generation, offset, revision: caughtUp ? revision : 0 },
            records,
            more: !caughtUp || !!cursor.before,
            gap: gap || truncated || (!partial && !end && bytes.length > 0),
            dropped: this.lost,
        }
    }

    get dropped() {
        return this.lost
    }
}
