import type { Response } from 'undici'
import type {
    BandcampView,
    EmailImportTrigger,
    GateView,
    ImportDelay,
    RecentRequest,
    ReleaseDecision,
    TrafficPurpose,
} from '@release-maestro/core'
import { importContext } from '../../logging/logger'
import { publicReleaseUrl } from '../../logging/identity'
import { BandcampHistory } from './bandcamp-history'
import { ImportMeasurements, requestContext } from './import-measurements'

const RECENT_ENTRIES = 1000
export type BandcampRequestDetails = {
    url: string
    purpose: TrafficPurpose
    queuedAt: number
    chainId: number
    hop: number
    retry?: number
}

/** Only an actual fetch earns a request row. A cache hit or gate decision
 * can be observed independently, even when both occur on the same hop. */
export class BandcampRequestJournal {
    private readonly entries: RecentRequest[] = []
    private readonly decisions: ReleaseDecision[] = []
    private attempts = 0
    private changes = 0
    private lostDecisions = false
    private readonly affected = new Set<string>()
    cooldown(purpose: TrafficPurpose) {
        this.affected.clear()
        this.history.increment(purpose, 'cooldowns')
    }
    private current?: ImportMeasurements
    constructor(readonly history = new BandcampHistory()) {}
    begin(importId: string, trigger: EmailImportTrigger, notify: (delay: ImportDelay | null) => void) {
        const measurement = new ImportMeasurements(
            importId,
            trigger,
            item => {
                if (this.decisions.length >= RECENT_ENTRIES) {
                    this.decisions.shift()
                    this.lostDecisions = true
                }
                this.decisions.push(item)
                this.changes++
            },
            notify,
            Date.now(),
            () => this.changes++,
        )
        this.current = measurement
        this.history.save(measurement.snapshot())
        return measurement
    }
    complete(measurement: ImportMeasurements) {
        if (this.current !== measurement) return
        this.history.save(measurement.finish())
        this.current = undefined
    }
    private forImport(id = importContext.getStore()) {
        return id === this.current?.importId ? this.current : undefined
    }
    policy(gate: { readonly state: GateView }) {
        this.current?.policy(gate.state)
    }
    queued() {
        this.forImport()?.wait(requestContext.getStore()?.lookup, 'queued')
    }
    admitted(purpose: TrafficPurpose) {
        this.forImport()?.wait(requestContext.getStore()?.lookup)
        this.history.increment(purpose, 'admissions')
    }
    refused(purpose: TrafficPurpose) {
        this.history.increment(purpose, 'refused')
    }
    cacheHit(purpose: TrafficPurpose, admitted: boolean) {
        this.history.increment(purpose, 'cacheHits')
        if (admitted) this.history.increment(purpose, 'afterAdmission')
        const summary = this.forImport()?.summary
        if (summary) summary.cacheHits++
    }
    start(
        { url, purpose, queuedAt, chainId, hop, retry }: BandcampRequestDetails,
        gate: Pick<GateView, 'epoch'>,
    ): RecentRequest {
        const startedAt = Date.now()
        const { lookup, itemId, retry: attempt } = requestContext.getStore() ?? {}
        const hostname = new URL(url).hostname
        const entry: RecentRequest = {
            id: ++this.attempts,
            chainId,
            hop,
            // A lookup retry starts a new chain. Subsequent redirect hops
            // only count their own retries after a server wait.
            retry: (retry ?? 0) + (hop === 0 ? (attempt ?? 0) : 0),
            startedAt,
            purpose,
            host: hostname === 'bandcamp.com' || hostname.endsWith('.bandcamp.com') ? 'Bandcamp' : 'custom',
            url: publicReleaseUrl(url),
            queueWaitMs: Math.max(0, startedAt - queuedAt),
            epoch: gate.epoch,
            status: null,
            durationMs: null,
            retryAfterMs: null,
            failed: false,
            importId: importContext.getStore(),
            lookup,
            itemId,
        }
        this.entries.push(entry)
        if (this.entries.length > RECENT_ENTRIES) this.entries.shift()
        this.history.increment(purpose, 'starts')
        this.history.increment(purpose, 'queueMs', entry.queueWaitMs)
        if (entry.retry > 0) this.history.increment(purpose, 'retries')
        const run = this.forImport()
        if (run) {
            run.wait(lookup, 'network')
            run.summary.starts++
            run.summary.queueMs += entry.queueWaitMs
        }
        return entry
    }
    response(entry: RecentRequest, response: Response, retryAfterMs: number | null = null) {
        entry.headersAt = Date.now()
        entry.status = response.status
        entry.retryAfterMs = retryAfterMs
        this.history.increment(entry.purpose, 'responses')
        if (response.status === 429) {
            this.history.increment(entry.purpose, 'rateLimited')
            const run = this.forImport(entry.importId)
            if (run) run.summary.rateLimited++
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            this.history.increment(entry.purpose, 'redirects')
        }
    }
    redirect(entry: RecentRequest, target: string) {
        entry.redirectTo = publicReleaseUrl(target)
    }
    finish(entry: RecentRequest, error?: string) {
        entry.durationMs = Math.max(0, Date.now() - entry.startedAt)
        entry.failed = !!error
        if (process.env.RELEASE_MAESTRO_BANDCAMP_DIAGNOSTICS === '1') {
            const { url, redirectTo, ...attributes } = entry
            console.info('[Bandcamp request]', attributes)
        }
        this.history.increment(entry.purpose, 'finished')
        this.history.increment(entry.purpose, 'durationMs', entry.durationMs)
        if (error) this.history.increment(entry.purpose, 'failed')
        const run = this.forImport(entry.importId)
        if (run) {
            run.summary.networkMs += entry.durationMs
            run.wait(entry.lookup)
        }
    }
    private readonly loading = new Set<{ id: string; changed: boolean }>()
    /** Follow album loads across a merge. A late track response must not
     * overwrite the album's status, even if the track ID survived. */
    hydrating(id: string, url: string) {
        const target = { id, changed: false }
        this.loading.add(target)
        return (result: ReleaseDecision['hydration']) => {
            this.loading.delete(target)
            // The page affected by a cooldown stays the same even if
            // this card changes ID or starts displaying another release.
            if (result === 'rate limited') {
                const key = publicReleaseUrl(url) ?? id
                if (!this.affected.has(key)) {
                    if (this.affected.size < RECENT_ENTRIES) {
                        this.affected.add(key)
                        this.history.increment('feed', 'affected')
                    } else this.history.gap = true
                }
            }
            if (!result || target.changed) return
            for (const decision of this.decisions) {
                if (decision.itemId === target.id) {
                    decision.hydration = result
                    this.changes++
                }
            }
        }
    }
    // A decision shows the last hydration observed while it pointed at
    // this release. Don't backfill loads that predate that association.
    merged(resolve: (id: string) => { id: string; changed: boolean }) {
        for (const target of this.loading) {
            const retained = resolve(target.id)
            target.id = retained.id
            target.changed ||= retained.changed
        }
        for (const decision of this.decisions) {
            if (!decision.itemId) continue
            const retained = resolve(decision.itemId)
            if (retained.changed || retained.id !== decision.itemId) {
                decision.itemId = retained.id
                if (retained.changed) delete decision.hydration
                this.changes++
            }
        }
    }
    private lastView?: { revision: number; structure: number }
    async view(gate: GateView, previous: number | null): Promise<BandcampView> {
        const history = await this.history.read()
        const revision = this.history.revision + this.changes
        const active = this.current?.snapshot()
        const structure = this.history.structure
        const updateIntervals = previous === this.lastView?.revision && this.lastView.structure === structure
        this.lastView = { revision, structure }
        return {
            revision,
            gate,
            now: Date.now(),
            active,
            delay: this.current?.delay,
            gap: this.history.gap || this.lostDecisions,
            evicted: Math.max(0, this.attempts - RECENT_ENTRIES),
            data:
                previous === revision
                    ? undefined
                    : {
                          updateIntervals,
                          history: updateIntervals
                              ? this.history.currentIntervals()
                              : history.filter(r => r.kind !== 'import' || r.importId !== active?.importId),
                          requests: this.entries,
                          decisions: this.decisions,
                      },
        }
    }
}
