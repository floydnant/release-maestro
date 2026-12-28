import { appendFileSync, mkdirSync, lstatSync, chmodSync } from 'node:fs'
import { appendFile, chmod, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import type { DiagnosticRecord } from '@release-maestro/core'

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
    private expectedEnd = 0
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
        const size = await inspect(this.current)
        if (size && (await this.needsDelimiter(size))) {
            await appendFile(this.current, '\n')
            this.expectedEnd = size + 1
        } else this.expectedEnd = size
        this.prepared = true
    }

    private async needsDelimiter(size: number) {
        const file = await open(this.current, 'r').catch((error: NodeJS.ErrnoException) => {
            // A peer can rotate after inspect. The append will create the new file.
            if (error.code !== 'ENOENT') throw error
            return undefined
        })
        if (!file) return false
        try {
            const last = Buffer.alloc(1)
            const { bytesRead } = await file.read(last, 0, 1, size - 1)
            return bytesRead === 1 && last[0] !== 10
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
                            await rename(this.current, this.backup)
                            size = 0
                        }
                    } finally {
                        lock.close()
                    }
                }
                // A peer can leave a torn line even after our startup repair. Check
                // one byte on unexpected growth, never on a normal local append.
                const separate = size && size !== this.expectedEnd && (await this.needsDelimiter(size))
                await appendFile(this.current, separate ? '\n' + batch : batch, { mode: 0o600 })
                this.expectedEnd = size + Buffer.byteLength(batch) + (separate ? 1 : 0)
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

    get dropped() {
        return this.lost
    }
}
