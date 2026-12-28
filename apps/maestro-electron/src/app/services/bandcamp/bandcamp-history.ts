import {
    bandcampRecordSchema,
    type BandcampRecord,
    type TrafficInterval,
    type TrafficPurpose,
    type ImportSummary,
} from '@release-maestro/core'
import { readdir, mkdir, lstat, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { sessionId } from '../../logging/logger'

const HOUR = 3600000
const retention = 30 * 24 * HOUR
const MAX_ROWS = 6000
const MAX_BYTES = 8 * 1024 * 1024
const fileName = 'bandcamp.jsonl'
const pending = '.bandcamp-pending-v1'
type Key = Exclude<keyof TrafficInterval, 'v' | 'sessionId' | 'purpose' | 'kind' | 'start' | 'end'>

/** Non-empty hourly intervals. Attribute each measurement to the time it
 * happened, including responses that arrive in a later hour than their start. */
export class BandcampHistory {
    private records: BandcampRecord[] = []
    private readonly buckets = new Map<TrafficPurpose, TrafficInterval>()
    private timer?: ReturnType<typeof setTimeout>
    private writing?: Promise<void>
    private dirty = false
    private readonly ready: Promise<void>
    private writable = true
    private claim?: string
    gap = false
    revision = 0
    // Between structural changes only the latest interval for a purpose can mutate.
    structure = 0
    currentIntervals() {
        return Array.from(this.buckets.values())
    }
    constructor(private readonly directory?: string) {
        this.ready = directory
            ? this.restore(directory).catch(async () => {
                  this.gap = true
                  this.writable = false
                  await this.release()
              })
            : Promise.resolve()
    }
    private async release() {
        if (this.claim) await rm(this.claim, { force: true }).catch(() => undefined)
        this.claim = undefined
    }
    async close() {
        await this.flush()
        this.writable = false
        clearTimeout(this.timer)
        await this.writing
        await this.release()
    }
    private async restore(directory: string) {
        // Publish a unique claim before looking for concurrent local launches.
        // On contention prefer a visible gap to overwriting another session.
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const own = '.bandcamp-owner-' + process.pid + '-' + randomUUID()
        const claim = join(directory, own)
        await writeFile(claim, '', { flag: 'wx', mode: 0o600 })
        this.claim = claim
        for (const name of await readdir(directory)) {
            if (name === own) continue
            const match = /^\.bandcamp-owner-([1-9]\d*)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.exec(
                name,
            )
            if (!match) continue
            try {
                process.kill(Number(match[1]), 0)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
                await rm(join(directory, name), { force: true })
                continue
            }
            throw new Error('Another process owns Bandcamp history')
        }
        // Only the owner can discard a partial replacement left after a crash.
        await rm(join(directory, pending), { force: true })
        const path = join(directory, fileName)
        const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err
            return undefined
        })
        if (!stat) return
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('Invalid history')
        const previous: BandcampRecord[] = []
        const lines = (await readFile(path, 'utf8')).split('\n')
        if (lines.length > MAX_ROWS + 1) throw new Error('Oversized history')
        for (const line of lines) {
            if (!line) continue
            try {
                const record = bandcampRecordSchema.parse(JSON.parse(line))
                if (record.end < record.start || record.end > Date.now()) throw new Error('Invalid interval')
                if (record.kind === 'import' && record.outcome === 'running') {
                    record.outcome = 'interrupted'
                    this.gap = true
                }
                previous.push(record)
            } catch {
                this.gap = true
            }
            if (previous.length % 100 === 0) await yieldTurn()
        }
        this.records = [...previous, ...this.records]
        this.structure++
        this.revision++
        if (this.prune() || this.gap) this.changed()
    }
    private prune() {
        const before = this.records.length
        const cutoff = Date.now() - retention
        this.records = this.records.filter(r => r.end > cutoff)
        if (this.records.length > MAX_ROWS) {
            this.records.splice(0, this.records.length - MAX_ROWS)
            this.gap = true
        }
        if (before === this.records.length) return false
        for (const [purpose, bucket] of this.buckets)
            if (!this.records.includes(bucket)) this.buckets.delete(purpose)
        this.structure++
        this.revision++
        return true
    }
    increment(purpose: TrafficPurpose, key: Key, by = 1) {
        const now = Date.now()
        const start = Math.floor(now / HOUR) * HOUR
        let bucket = this.buckets.get(purpose)
        if (!bucket || bucket.start !== start) {
            bucket = {
                v: 1,
                sessionId,
                kind: 'traffic',
                start,
                end: now,
                purpose,
                starts: 0,
                admissions: 0,
                refused: 0,
                cacheHits: 0,
                afterAdmission: 0,
                responses: 0,
                rateLimited: 0,
                cooldowns: 0,
                redirects: 0,
                retries: 0,
                failed: 0,
                finished: 0,
                queueMs: 0,
                durationMs: 0,
                affected: 0,
            }
            this.buckets.set(purpose, bucket)
            this.records.push(bucket)
            this.structure++
            this.prune()
        }
        bucket.end = Math.max(now, bucket.end)
        bucket[key] += by
        this.changed()
    }
    save(summary: ImportSummary) {
        const index = this.records.findIndex(r => r.kind === 'import' && r.importId === summary.importId)
        if (index < 0) this.records.push(summary)
        else this.records[index] = summary
        this.structure++
        this.prune()
        this.changed()
    }
    async read() {
        await this.ready
        if (this.prune()) this.changed()
        return this.records
    }
    private changed() {
        this.revision++
        if (!this.directory || !this.writable) return
        this.dirty = true
        this.timer ??= setTimeout(() => void this.flush(), 10000)
    }
    async flush() {
        await this.ready
        clearTimeout(this.timer)
        this.timer = undefined
        // Several callers can resume together after a slow write. Recheck
        // ownership after every await so quit also waits for a queued replacement.
        while (this.writing) await this.writing
        if (!this.directory || !this.dirty || !this.writable) return
        this.dirty = false
        this.prune()
        this.writing = this.replace(this.directory)
            .catch(() => {
                this.gap = true
                this.dirty = true
            })
            .finally(() => {
                this.writing = undefined
            })
        await this.writing
    }
    private async replace(directory: string) {
        const lines: string[] = []
        // Capture the set before yielding. Mutations during a write set dirty again.
        const snapshot = this.records.slice()
        for (const row of snapshot) {
            lines.push(JSON.stringify(row) + '\n')
            if (lines.length % 100 === 0) await yieldTurn()
        }
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const temp = join(directory, pending)
        try {
            await writeFile(temp, lines.join(''), { flag: 'wx', mode: 0o600 })
            await rename(temp, join(directory, fileName))
        } finally {
            await rm(temp, { force: true })
        }
    }
}
