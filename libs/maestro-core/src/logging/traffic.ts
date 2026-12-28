import { z } from 'zod'
import { emailImportTriggerSchema } from '../schemas/email.schema'

export const requestPurposes = ['feed', 'import', 'preview'] as const
export type TrafficPurpose = (typeof requestPurposes)[number]
const count = z.int().nonnegative()
const header = { v: z.literal(1), sessionId: z.uuid(), start: count, end: count }
export const trafficIntervalSchema = z.strictObject({
    ...header,
    kind: z.literal('traffic'),
    purpose: z.enum(requestPurposes),
    starts: count,
    admissions: count,
    refused: count,
    cacheHits: count,
    afterAdmission: count,
    responses: count,
    rateLimited: count,
    cooldowns: count,
    redirects: count,
    retries: count,
    failed: count,
    finished: count,
    queueMs: count,
    durationMs: count,
    affected: count,
})
export type TrafficInterval = z.infer<typeof trafficIntervalSchema>
export const delayLabels = {
    reading: 'Reading Mail',
    resolving: 'Resolving releases',
    feed: 'Waiting for the feed',
    capacity: 'Waiting for app capacity',
    cooldown: 'Rate limited · waiting to retry',
    network: 'Waiting for a response',
    saving: 'Saving in order',
    checkpoint: 'Finishing import',
} as const
export type ImportPhase = keyof typeof delayLabels
export interface ImportDelay {
    importId: string
    phase: ImportPhase
    until?: number
}
const elapsed = z.strictObject({
    reading: count,
    resolving: count,
    feed: count,
    capacity: count,
    cooldown: count,
    network: count,
    saving: count,
    checkpoint: count,
})
export const importSummarySchema = z.strictObject({
    ...header,
    kind: z.literal('import'),
    importId: z.uuid(),
    trigger: emailImportTriggerSchema,
    initialTrigger: emailImportTriggerSchema,
    mode: z.enum(['full', 'incremental', 'unknown']),
    outcome: z.enum(['running', 'completed', 'cancelled', 'failed', 'interrupted']),
    checkpoint: z.enum(['pending', 'advanced', 'unchanged', 'withheld', 'failed']),
    total: count,
    exported: count,
    skipped: count,
    unrecognized: count,
    announcements: count,
    purchases: count,
    lookups: count,
    shared: count,
    stored: count,
    parents: count,
    keptLinks: count,
    saved: count,
    items: count,
    newlyImported: count.nullable(),
    retries: count,
    starts: count,
    rateLimited: count,
    cacheHits: count,
    queueMs: count,
    networkMs: count,
    orderedWaitMs: count,
    maxHeld: count,
    elapsed,
})
export type ImportSummary = z.infer<typeof importSummarySchema>
export const bandcampRecordSchema = z.discriminatedUnion('kind', [trafficIntervalSchema, importSummarySchema])
export type BandcampRecord = z.infer<typeof bandcampRecordSchema>
export interface GateView {
    policyChange?: { reason: 'rate-limit' | 'success'; at: number }
    epoch: number
    cooldownUntil: number
    serverUntil: number
    backoffMs: number
    foregroundLeases: number
    backgroundIntervalMs: number
    backgroundLimit: number
    activeForeground: number
    activeBackground: number
    queued: number
    queuedByPurpose: Record<TrafficPurpose, number>
    budgetReadyAt: number
    windowStarts: number
    windowLimit: number
    readyAt: number
    quietUntil: number
}
export const requestSchema = z.strictObject({
    id: count,
    chainId: count,
    hop: count,
    retry: count,
    purpose: z.enum(requestPurposes),
    importId: z.uuid().optional(),
    lookup: count.optional(),
    itemId: z.uuid().optional(),
    host: z.enum(['custom', 'Bandcamp']),
    url: z.string().optional(),
    redirectTo: z.string().optional(),
    startedAt: count,
    headersAt: count.optional(),
    queueWaitMs: count,
    status: count.nullable(),
    durationMs: count.nullable(),
    retryAfterMs: count.nullable(),
    epoch: count,
    failed: z.boolean(),
})
export const decisionSchema = z.strictObject({
    importId: z.uuid(),
    notification: count,
    lookup: count,
    result: z.enum([
        'direct',
        'shared',
        'pending',
        'cancelled',
        'stopped',
        'stored',
        'parent',
        'resolved',
        'kept',
        'failed',
    ]),
    itemId: z.uuid().optional(),
    hydration: z.enum(['loaded', 'failed', 'rate limited']).optional(),
})

export type RecentRequest = z.infer<typeof requestSchema>
export type ReleaseDecision = z.infer<typeof decisionSchema>
export interface BandcampView {
    gate: GateView
    now: number
    revision: number
    gap: boolean
    evicted: number
    active?: ImportSummary
    delay?: ImportDelay
    data?: {
        updateIntervals?: boolean
        history: BandcampRecord[]
        requests: RecentRequest[]
        decisions: ReleaseDecision[]
    }
}
