import { appendFileSync } from 'node:fs'
import { appendFile, chmod, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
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

export class DiagnosticFiles {
    private readonly current: string
    private readonly backup: string
    private timer?: ReturnType<typeof setTimeout>
    private pending = ''
    private bytes = 0
    private active?: Promise<void>
    private lost = 0
    private prepared = false
    private readonly ready: Promise<void>
    private fatal = false

    constructor(
        private readonly directory: string,
        private readonly lossRecord: (dropped: number) => DiagnosticRecord,
        guide?: string,
    ) {
        this.current = join(directory, 'main.log')
        this.backup = join(directory, 'main.old.log')
        this.ready = this.prepare(guide).catch(() => this.noteLoss(1))
    }

    private async prepare(guide?: string) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        await inspect(this.backup)
        const size = await inspect(this.current)
        if (size) {
            const file = await open(this.current, 'r')
            try {
                const last = Buffer.alloc(1)
                await file.read(last, 0, 1, size - 1)
                if (last[0] !== 10) await appendFile(this.current, '\n')
            } finally {
                await file.close()
            }
        }
        this.prepared = true
        if (guide) {
            const path = join(this.directory, 'README.md')
            await inspect(path)
            await writeFile(path, await readFile(guide), { mode: 0o600 })
        }
    }

    private noteLoss(count: number) {
        if (!this.lost) console.warn('Some diagnostic data is unavailable')
        this.lost += count
    }

    enqueue(record: DiagnosticRecord) {
        if (this.fatal) return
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
            if (this.pending && !this.fatal) void this.flush()
        })
        return this.active
    }

    private async drain() {
        await this.ready
        while (this.pending && !this.fatal) {
            let batch = this.pending
            this.pending = ''
            this.bytes = 0
            const lost = this.lost
            this.lost = 0
            if (lost) batch += JSON.stringify(this.lossRecord(lost)) + '\n'
            try {
                if (!this.prepared) await this.prepare()
                const size = await inspect(this.current)
                if (size && size + Buffer.byteLength(batch) > FILE_LIMIT) {
                    await rename(this.current, this.backup)
                }
                await appendFile(this.current, batch, { mode: 0o600 })
            } catch {
                this.prepared = false
                this.noteLoss(lost + batch.split('\n').length - 1 - (lost ? 1 : 0))
            }
        }
    }

    /** Only the fatal monitor can bypass normal batching. Do not retry in-flight bytes. */
    finalWrite(record: DiagnosticRecord) {
        this.fatal = true
        clearTimeout(this.timer)
        try {
            if (this.prepared)
                appendFileSync(this.current, '\n' + this.pending + JSON.stringify(record) + '\n', {
                    mode: 0o600,
                })
        } catch {
            /* The process is about to exit. */
        }
    }

    get dropped() {
        return this.lost
    }
}
