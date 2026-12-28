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

export class DiagnosticFiles {
    private readonly current: string
    private readonly backup: string
    private timer?: ReturnType<typeof setTimeout>
    private pending = ''
    private bytes = 0
    private active?: Promise<void>
    private lost = 0
    private prepared = false
    private rotation?: Promise<void>
    private generation = 0
    private revision = 1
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
                            this.rotation = rename(this.current, this.backup)
                            try {
                                await this.rotation
                                this.generation++
                            } finally {
                                this.rotation = undefined
                            }
                        }
                    } finally {
                        lock.close()
                    }
                }
                await this.append(batch)
                this.revision++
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
            this.revision++
        } catch {
            this.prepared = false
            this.noteLoss(dropped + batch.split('\n').length - 1 - (dropped ? 1 : 0))
        }
    }

    /** Each reader owns its next byte, across both history and live delivery.
     * Rotation moves a generation to backup. Never block the writer on a reader.
     * Discard a read that raced rename and resume from the same cursor. */
    async read(cursor: LogCursor | null): Promise<LogPage> {
        await this.ready
        if (cursor && cursor.generation === this.generation && cursor.revision === this.revision)
            return { cursor, records: [], gap: false, more: false, dropped: this.lost }
        for (let attempt = 0; attempt < 3; attempt++) {
            await this.rotation
            const current = this.generation
            const revision = this.revision
            let generation = cursor?.generation ?? current - 1
            let offset = cursor?.offset ?? 0
            let gap = generation < current - 1 || generation > current
            if (gap) {
                generation = current - 1
                offset = 0
            }
            const path = generation === current ? this.current : this.backup
            try {
                const size = await inspect(path)
                if (offset > size) {
                    gap = true
                    offset = 0
                }
                const length = Math.min(size - offset, 96 * 1024)
                let buffer = Buffer.alloc(length)
                if (length) {
                    const file = await open(path, 'r')
                    try {
                        const { bytesRead } = await file.read(buffer, 0, length, offset)
                        buffer = buffer.subarray(0, bytesRead)
                    } finally {
                        await file.close()
                    }
                }
                if (this.rotation || current !== this.generation) continue
                const records: DiagnosticRecord[] = []
                const end = buffer.lastIndexOf(10) + 1
                if (end) {
                    for (const line of buffer.toString('utf8', 0, end - 1).split('\n')) {
                        if (!line) continue
                        const record = readRecord(line)
                        if (record) records.push(record)
                        else gap = true
                    }
                    offset += end
                } else if (length && (this.active || revision !== this.revision) && generation === current) {
                    return {
                        cursor: { generation, offset, revision: 0 },
                        more: false,
                        records,
                        gap,
                        dropped: this.lost,
                    }
                } else if (length) {
                    // Ignore a torn tail or skip an overlong damaged line.
                    gap = true
                    offset += length
                }
                if (offset >= size && generation < current) {
                    generation++
                    offset = 0
                }
                const more = (offset < size && (end > 0 || length > 0)) || path === this.backup
                return {
                    cursor: { generation, offset, revision: more ? 0 : revision },
                    more,
                    records,
                    gap,
                    dropped: this.lost,
                }
            } catch (error) {
                if (!this.rotation && current === this.generation) throw error
            }
        }
        throw new Error('Logs rotated during every read')
    }

    get dropped() {
        return this.lost
    }
}
