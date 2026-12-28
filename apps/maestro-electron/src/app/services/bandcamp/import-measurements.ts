import { AsyncLocalStorage } from 'node:async_hooks'
import {
    type EmailImportProgress,
    type EmailImportTrigger,
    type GateView,
    type ImportDelay,
    type ImportPhase,
    type ImportSummary,
    type ReleaseDecision,
} from '@release-maestro/core'
import { sessionId } from '../../logging/logger'

/** One link across transient retries, cooldown retries and redirect hops. */
export const requestContext = new AsyncLocalStorage<{ lookup?: number; retry?: number; itemId?: string }>()
type Wait = 'queued' | 'network'
export class ImportMeasurements {
    readonly summary: ImportSummary
    private readonly waits = new Map<number, Wait>()
    private readonly decisions = new Map<string, ReleaseDecision[]>()
    private readonly recentLinks: string[] = []
    private gate?: GateView
    private front?: number
    private held = 0
    private reading = true
    private saving = false
    private changedAt: number
    private visibleAt: number
    private timer?: ReturnType<typeof setTimeout>
    private timerAt?: number
    private announced?: ImportDelay
    private sealed = false
    constructor(
        readonly importId: string,
        trigger: EmailImportTrigger,
        private readonly remember: (item: ReleaseDecision) => void,
        private readonly notify: (delay: ImportDelay | null) => void,
        now = Date.now(),
        private readonly changed?: () => void,
    ) {
        this.changedAt = this.visibleAt = now
        this.summary = {
            v: 1,
            kind: 'import',
            sessionId,
            importId,
            start: now,
            end: now,
            trigger,
            initialTrigger: trigger,
            mode: 'unknown',
            outcome: 'running',
            checkpoint: 'pending',
            exported: 0,
            total: 0,
            skipped: 0,
            unrecognized: 0,
            announcements: 0,
            purchases: 0,
            lookups: 0,
            shared: 0,
            stored: 0,
            parents: 0,
            keptLinks: 0,
            saved: 0,
            items: 0,
            newlyImported: null,
            retries: 0,
            starts: 0,
            rateLimited: 0,
            cacheHits: 0,
            queueMs: 0,
            networkMs: 0,
            orderedWaitMs: 0,
            maxHeld: 0,
            elapsed: {
                reading: 0,
                resolving: 0,
                feed: 0,
                capacity: 0,
                cooldown: 0,
                network: 0,
                saving: 0,
                checkpoint: 0,
            },
        }
        this.publish()
    }
    private cause(at: number): ImportDelay {
        const gate = this.gate
        const delay = (phase: ImportPhase, until?: number) => ({ importId: this.importId, phase, until })
        if (this.saving) return delay('saving')
        if (this.reading) return delay('reading')
        if (this.front === undefined)
            return delay(this.summary.saved < this.summary.exported ? 'saving' : 'checkpoint')
        const wait = this.waits.get(this.front)
        if (wait === 'network') return delay('network')
        if (wait !== 'queued' || !gate) return delay('resolving')
        if (gate.cooldownUntil > at) return delay('cooldown', gate.cooldownUntil)
        if (gate.foregroundLeases || gate.activeForeground) return delay('feed')
        if (gate.quietUntil > at) return delay('feed', gate.quietUntil)
        if (gate.activeBackground >= gate.backgroundLimit || gate.queuedByPurpose.preview)
            return delay('capacity')
        if (gate.readyAt > at) return delay('capacity', gate.readyAt)
        return delay('resolving')
    }
    get delay() {
        const until = this.gate?.cooldownUntil ?? 0
        if (until > Date.now() && [...this.waits.values()].includes('queued'))
            return { phase: 'cooldown' as const, importId: this.importId, until }
        return this.cause(Date.now())
    }
    // Time belongs to one primary cause. Split at known policy deadlines even
    // when a held foreground lease means no pump happened at that boundary.
    private advance() {
        if (this.sealed) return
        const now = Math.max(this.changedAt, Date.now())
        while (this.changedAt < now) {
            const { phase, until } = this.cause(this.changedAt)
            const end = Math.min(now, Math.ceil(until ?? now))
            const ms = end - this.changedAt
            this.summary.elapsed[phase] += ms
            if (this.held > 0 && !this.saving) this.summary.orderedWaitMs += ms
            this.changedAt = end
        }
        this.summary.end = now
    }
    snapshot() {
        this.advance()
        return { ...this.summary, elapsed: { ...this.summary.elapsed } }
    }
    private publish() {
        if (this.sealed) return
        const now = Date.now()
        const delay = this.delay
        const visible = delay.phase === 'cooldown' || now >= this.visibleAt + 5000
        const next = visible ? delay : undefined
        if (next?.phase !== this.announced?.phase || next?.until !== this.announced?.until) {
            this.announced = next
            this.notify(next ?? null)
        }
        const at = visible ? delay.until : this.visibleAt + 5000
        // An earlier check can cheaply re-evaluate a moving five-second threshold.
        // Pull a distant policy timer forward as soon as visible progress resumes.
        if (at === this.timerAt || (at !== undefined && this.timerAt !== undefined && this.timerAt < at))
            return
        this.timerAt = at
        if (at === undefined) {
            clearTimeout(this.timer)
            this.timer = undefined
        } else {
            clearTimeout(this.timer)
            this.timer = setTimeout(
                () => {
                    this.timer = undefined
                    this.timerAt = undefined
                    this.publish()
                },
                Math.min(2147483647, Math.max(1, at - now)),
            )
        }
    }
    progress(update: EmailImportProgress, trigger: EmailImportTrigger) {
        if (this.sealed) return
        this.advance()
        this.summary.trigger = trigger
        if (update.phase === 'started' || update.phase === 'processing' || update.phase === 'finishing') {
            if (update.phase === 'processing') {
                this.summary.exported = update.current
                this.summary.total = update.total
            }
            this.visibleAt = Date.now()
            this.publish()
            return
        }
        this.sealed = true
        clearTimeout(this.timer)
        if (this.announced) this.notify(null)
        this.summary.outcome = update.phase === 'error' ? 'failed' : update.phase
        if (update.phase === 'completed') this.summary.newlyImported = update.newlyImported
        if (this.summary.checkpoint === 'pending') this.summary.checkpoint = 'withheld'
        for (const decisions of this.decisions.values())
            for (const item of decisions)
                if (item.result === 'pending')
                    item.result = update.phase === 'cancelled' ? 'cancelled' : 'stopped'
        this.decisions.clear()
        this.recentLinks.length = 0
    }
    replay() {
        if (this.announced && !this.sealed) this.notify(this.announced)
    }
    finish() {
        // A failed progress sink can bypass the terminal update.
        if (!this.sealed) this.progress({ phase: 'error', errorMessage: '' }, this.summary.trigger)
        return this.snapshot()
    }
    policy(gate: GateView) {
        this.advance()
        this.gate = gate
        this.publish()
    }
    wait(lookup: number | undefined, state?: Wait) {
        if (this.sealed || lookup === undefined) return
        this.advance()
        if (state) this.waits.set(lookup, state)
        else this.waits.delete(lookup)
        this.publish()
    }
    queue(reading: boolean, front: number | undefined, blocked: number) {
        this.advance()
        this.reading = reading
        this.front = front
        this.held = blocked
        this.summary.maxHeld = Math.max(this.summary.maxHeld, blocked)
        this.publish()
    }
    save(active: boolean) {
        this.advance()
        this.saving = active
        this.publish()
    }
    notification(
        urls: string[],
        lookups: string[],
        idOf: (url: string) => number | undefined,
        resolved: (url: string) => boolean,
    ) {
        const previous = this.summary.lookups
        this.summary.lookups += lookups.length
        for (const url of urls) {
            const lookup = idOf(url) ?? 0
            if (lookup && lookup <= previous) this.summary.shared++
            if (this.recentLinks.length >= 1000) {
                const expired = this.recentLinks.shift()
                if (expired !== undefined) {
                    const list = this.decisions.get(expired)
                    list?.shift()
                    if (!list?.length) this.decisions.delete(expired)
                }
            }
            const related = this.decisions.get(url) ?? []
            const item: ReleaseDecision = {
                importId: this.importId,
                notification: this.summary.exported,
                lookup,
                result: related[0]?.result ?? (lookup ? (resolved(url) ? 'shared' : 'pending') : 'direct'),
            }
            related.push(item)
            this.recentLinks.push(url)
            this.decisions.set(url, related)
            this.remember(item)
        }
    }
    resolved(url: string, result: ReleaseDecision['result']) {
        if (this.sealed) return
        for (const item of this.decisions.get(url) ?? []) item.result = result
        this.changed?.()
        if (result === 'kept') this.summary.keptLinks++
    }
    committed(itemId: string, urls: string[]) {
        this.changed?.()
        for (const url of urls) for (const item of this.decisions.get(url) ?? []) item.itemId = itemId
    }
}
