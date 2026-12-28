import type { GateView, TrafficPurpose } from '@release-maestro/core'
export type BandcampRequestPurpose = TrafficPurpose
type Change = NonNullable<GateView['policyChange']>
type Policy = Pick<GateView, 'backgroundIntervalMs' | 'backgroundLimit' | 'windowLimit'>

// bandcamp-fetch 3.2.1 uses 200ms between operation starts and five concurrent operations.
// Keep one fewer background slot; feed requests retain separate capacity instead of waiting on bodies.
// These are starting policies, not a published Bandcamp quota.
const MIN_BACKGROUND_INTERVAL_MS = 200
const MAX_BACKGROUND_REQUESTS = 4
const RATE_LIMIT_BACKGROUND_INTERVAL_MS = 3000
const MAX_BACKGROUND_INTERVAL_MS = 30_000
const FOREGROUND_QUIET_MS = 2000
const MAX_FOREGROUND_REQUESTS = 5
const RATE_LIMIT_BACKOFF_MS = 30_000
const MAX_RATE_LIMIT_BACKOFF_MS = 5 * 60_000
// Observed 429s around 180 starts despite different one-minute rates. Smooth short bursts,
// then bound longer traffic to reserve feed headroom. These limits are policy, not a known quota.
const REQUEST_BUDGET_COST_MS = 500
const REQUEST_BURST_TOLERANCE_MS = 29 * REQUEST_BUDGET_COST_MS
const MAX_FEED_BUDGET_DELAY_MS = 15_000
const REQUEST_WINDOW_MS = 5 * 60_000
const INITIAL_WINDOW_LIMIT = 150
const MIN_WINDOW_LIMIT = 30

/** Releases an admitted request's slot; null when a cooldown turned a feed or preview request away. */
type Permit = (() => void) | null
type WaitingRequest = {
    purpose: BandcampRequestPurpose
    signal: AbortSignal
    resolve: (permit: Permit) => void
    reject: (error: unknown) => void
    onAbort: () => void
}

/**
 * Owns admission for all Bandcamp requests.
 *
 * - Feed requests start at once, up to five at a time. While a feed load holds the foreground, and
 *   for two seconds after, background work waits.
 * - Background requests (previews before imports) share four slots, start at least 200 ms apart,
 *   and follow a short burst budget and a five-minute window. Feed starts count against both.
 * - A 429 starts a cooldown. Feed and preview requests are refused during it; imports wait. A
 *   rejection streak also slows background work and lowers the window limit once; clean background
 *   responses restore the spacing, then the concurrency. Rate-limit epochs keep a burst of late
 *   responses from counting as several attempts.
 */
export class BandcampRequestGate {
    private waiting: WaitingRequest[] = []
    private wakeup: ReturnType<typeof setTimeout> | undefined
    private foregroundLeases = 0
    private activeForeground = 0
    private activeBackground = 0
    private backgroundLimit = MAX_BACKGROUND_REQUESTS
    private quietUntil = 0
    private nextBackgroundAt = 0
    private backgroundInterval = MIN_BACKGROUND_INTERVAL_MS
    private cleanBackgroundResponses = 0
    private consecutiveRateLimits = 0
    private cooldown = 0
    private rateLimitEpoch = 0
    // Virtual finish time: background starts wait until the burst allowance catches up.
    private budgetFinishAt = 0
    private requestStarts: number[] = []
    private windowLimit = INITIAL_WINDOW_LIMIT

    private serverUntil = 0
    private backoffMs = 0
    private observer?: () => void
    private policyChange?: Change
    private report?: (change: Change, policy: Policy) => void

    private changed(reason: Change['reason']) {
        this.policyChange = { reason, at: Date.now() }
        this.report?.(this.policyChange, {
            backgroundIntervalMs: this.backgroundInterval,
            backgroundLimit: this.backgroundLimit,
            windowLimit: this.windowLimit,
        })
    }
    observe(listener: () => void, report?: (change: Change, policy: Policy) => void) {
        this.report = report
        this.observer = listener
    }
    get epoch() {
        return this.rateLimitEpoch
    }
    get cooldownUntil() {
        return this.cooldown
    }
    get state(): GateView {
        const now = Date.now()
        const queuedByPurpose = { feed: 0, preview: 0, import: 0 }
        for (const entry of this.waiting) queuedByPurpose[entry.purpose]++
        const starts = this.startsInWindow(now)
        return {
            serverUntil: this.serverUntil,
            backoffMs: this.backoffMs,
            queuedByPurpose,
            readyAt: this.backgroundReadyAt(starts),
            quietUntil: this.quietUntil,
            cooldownUntil: this.cooldown,
            epoch: this.rateLimitEpoch,
            policyChange: this.policyChange,
            backgroundIntervalMs: this.backgroundInterval,
            backgroundLimit: this.backgroundLimit,
            foregroundLeases: this.foregroundLeases,
            activeForeground: this.activeForeground,
            activeBackground: this.activeBackground,
            queued: this.waiting.length,
            budgetReadyAt: Math.max(0, this.budgetFinishAt - REQUEST_BURST_TOLERANCE_MS),
            windowStarts: starts.length,
            windowLimit: this.windowLimit,
        }
    }

    holdForeground(): () => void {
        this.foregroundLeases++
        this.pump()
        return this.once(() => {
            this.foregroundLeases--
            this.quietUntil = Math.max(this.quietUntil, Date.now() + FOREGROUND_QUIET_MS)
            this.pump()
        })
    }

    acquire(purpose: BandcampRequestPurpose, signal: AbortSignal): Promise<Permit> {
        signal.throwIfAborted()
        return new Promise((resolve, reject) => {
            const request: WaitingRequest = {
                purpose,
                signal,
                resolve,
                reject,
                onAbort: () => {
                    this.waiting = this.waiting.filter(item => item !== request)
                    signal.removeEventListener('abort', request.onAbort)
                    reject(signal.reason)
                    this.pump()
                },
            }
            signal.addEventListener('abort', request.onAbort, { once: true })
            this.waiting.push(request)
            this.pump()
        })
    }

    rateLimited(retryAfterMs: number | null, requestEpoch: number): number {
        const now = Date.now()
        if (retryAfterMs !== null) this.serverUntil = Math.max(this.serverUntil, now + retryAfterMs)
        // A burst counts as one attempt. Late responses cannot suppress the next attempt's backoff.
        if (this.rateLimitEpoch === requestEpoch) {
            // Reduce the ceiling once per rejection streak. Further rejections may be the same
            // server penalty, and a small retry count cannot establish a smaller traffic quota.
            if (this.consecutiveRateLimits === 0)
                this.windowLimit = Math.max(MIN_WINDOW_LIMIT, Math.floor(0.75 * this.windowLimit))
            this.consecutiveRateLimits++
            this.rateLimitEpoch++
            this.backgroundLimit = 1
            this.backgroundInterval = Math.min(
                Math.max(RATE_LIMIT_BACKGROUND_INTERVAL_MS, this.backgroundInterval * 2),
                MAX_BACKGROUND_INTERVAL_MS,
            )
            const backoff = Math.min(
                RATE_LIMIT_BACKOFF_MS * 2 ** (this.consecutiveRateLimits - 1),
                MAX_RATE_LIMIT_BACKOFF_MS,
            )
            this.backoffMs = backoff
            // Retry-After is a minimum wait, not a guarantee that the next attempt will succeed.
            this.cooldown = Math.max(this.cooldown, now + Math.max(retryAfterMs ?? 0, backoff))
            this.changed('rate-limit')
        } else if (retryAfterMs !== null) {
            // One rejected burst has one recovery deadline; only a longer server wait extends it.
            this.cooldown = Math.max(this.cooldown, now + retryAfterMs)
        }
        this.cleanBackgroundResponses = 0
        this.pump()
        return this.cooldown
    }

    succeeded(purpose: BandcampRequestPurpose, requestEpoch: number): void {
        if (this.rateLimitEpoch !== requestEpoch) return
        this.consecutiveRateLimits = 0
        if (purpose === 'feed') return
        if (++this.cleanBackgroundResponses < 20) return
        this.cleanBackgroundResponses = 0
        if (this.backgroundInterval > MIN_BACKGROUND_INTERVAL_MS)
            this.backgroundInterval = Math.max(MIN_BACKGROUND_INTERVAL_MS, this.backgroundInterval / 2)
        else if (this.backgroundLimit < MAX_BACKGROUND_REQUESTS) this.backgroundLimit++
        else return
        this.changed('success')
    }

    private once(action: () => void): () => void {
        let released = false
        return () => {
            if (released) return
            released = true
            action()
        }
    }

    private admit(request: WaitingRequest, release: Permit): void {
        this.waiting = this.waiting.filter(item => item !== request)
        request.signal.removeEventListener('abort', request.onAbort)
        request.resolve(release)
    }

    private startsInWindow(now: number): number[] {
        return this.requestStarts.filter(start => start > now - REQUEST_WINDOW_MS)
    }

    /** Admits every waiting request the current state allows, then sleeps until the next can start. */
    private pump(): void {
        clearTimeout(this.wakeup)
        this.wakeup = undefined
        const now = Date.now()
        this.requestStarts = this.startsInWindow(now)
        if (this.cooldown > now) this.refuseDuringCooldown()
        else this.admitFeed(now)
        this.admitBackground(now)
        this.observer?.()
    }

    /** Feed and preview requests fail fast during a cooldown; only imports wait it out. */
    private refuseDuringCooldown(): void {
        for (const request of [...this.waiting]) {
            if (request.purpose !== 'import') this.admit(request, null)
        }
    }

    /** Feed requests start at once, up to five, without waiting for any budget or background work. */
    private admitFeed(now: number): void {
        for (const request of [...this.waiting]) {
            if (request.purpose !== 'feed' || this.activeForeground >= MAX_FOREGROUND_REQUESTS) continue
            this.activeForeground++
            this.requestStarts.push(now)
            // Feed traffic still spends the budget, which holds background work back instead.
            this.budgetFinishAt = Math.min(
                Math.max(this.budgetFinishAt, now) + REQUEST_BUDGET_COST_MS,
                now + REQUEST_BURST_TOLERANCE_MS + MAX_FEED_BUDGET_DELAY_MS,
            )
            this.admit(
                request,
                this.once(() => {
                    this.activeForeground--
                    this.pump()
                }),
            )
        }
    }

    /**
     * Previews, then imports, start while no feed work is active or held and a background slot is
     * free, each once every pacing constraint allows it. Otherwise the gate wakes up when it does.
     */
    private admitBackground(now: number): void {
        while (
            !this.foregroundLeases &&
            !this.activeForeground &&
            this.activeBackground < this.backgroundLimit
        ) {
            const next =
                this.waiting.find(request => request.purpose === 'preview') ??
                this.waiting.find(request => request.purpose === 'import')
            if (!next) return
            const readyAt = this.backgroundReadyAt()
            if (readyAt > now) {
                // Node turns an overflowing timer into a 1 ms wait. Keep the actual deadline
                // and recheck it after each bounded sleep, including late Retry-After extensions.
                this.wakeup = setTimeout(() => this.pump(), Math.min(2_147_483_647, readyAt - now))
                return
            }
            this.activeBackground++
            this.requestStarts.push(now)
            this.budgetFinishAt = Math.max(this.budgetFinishAt, now) + REQUEST_BUDGET_COST_MS
            this.nextBackgroundAt = now + this.backgroundInterval
            this.admit(
                next,
                this.once(() => {
                    this.activeBackground--
                    this.pump()
                }),
            )
            // The next start waits for its paced slot, not for this request's body.
        }
    }

    /** The earliest time the next background request may start. */
    private backgroundReadyAt(starts = this.requestStarts): number {
        // Feed may exceed the window limit. Wait for enough starts, not just the oldest, to expire.
        const windowStart = starts.at(-this.windowLimit)
        return Math.max(
            // Spacing between background starts.
            this.nextBackgroundAt,
            // The tail after a feed load.
            this.quietUntil,
            // Leave the first post-cooldown window for the renderer's automatic foreground retry.
            this.cooldown ? this.cooldown + FOREGROUND_QUIET_MS : 0,
            // The short burst budget.
            this.budgetFinishAt - REQUEST_BURST_TOLERANCE_MS,
            // The sustained five-minute window.
            windowStart === undefined ? 0 : windowStart + REQUEST_WINDOW_MS,
        )
    }
}
