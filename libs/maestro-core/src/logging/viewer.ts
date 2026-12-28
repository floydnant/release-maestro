import type { BandcampView, ImportSummary } from './traffic'
import { z } from 'zod'
import { defineIpcRequest, type PayloadArgs, type PayloadOf, type ResponseOf } from '../ipc/ipc-contract'
import { type DiagnosticRecord, rendererDiagnosticSchema, recordSchema } from './diagnostic-log'

const cursor = z.strictObject({
    generation: z.number().int(),
    offset: z.number().int().nonnegative(),
    before: z
        .strictObject({ oldest: z.int(), generation: z.int(), end: z.int().nonnegative().optional() })
        .optional(),
    revision: z.number().int().nonnegative(),
})
export type LogCursor = z.infer<typeof cursor>
export interface LogPage {
    cursor: LogCursor
    records: DiagnosticRecord[]
    reset?: boolean
    older?: boolean
    more: boolean
    gap: boolean
    dropped: number
}
export interface ActiveOperation {
    operation: string
    label: string
    phase: string
    startedAt: number
}
export interface ViewerSnapshot extends Omit<LogPage, 'cursor'> {
    cursor: LogCursor | null
    focusImport?: string
    logsUnavailable?: boolean
    active: ActiveOperation[]
    sessionId: string
    pinned: boolean
}

const milliseconds = z.int().min(0).max(8640000000000000)
export const reportSelectionSchema = z
    .strictObject({
        includeRequests: z.boolean(),
        scope: z.discriminatedUnion('type', [
            z.strictObject({ type: z.literal('import'), importId: z.uuid() }),
            z.strictObject({ type: z.literal('session') }),
            z.strictObject({ type: z.literal('range'), from: milliseconds, until: milliseconds }),
            z.strictObject({ type: z.literal('all') }),
        ]),
    })
    .refine(({ scope }) => scope.type !== 'range' || scope.from < scope.until)
export type ReportSelection = z.infer<typeof reportSelectionSchema>
export interface ReportManifest {
    v: 1
    kind: 'report'
    version: string
    platform: string
    exportedAt: number
    selection: ReportSelection
    from: number | null
    until: number | null
    sessionId?: string
    events: number
    imports: number
    intervals: number
    requests: number
    decisions: number
    gaps: string[]
}
export interface ReportPreview {
    id: string
    manifest: ReportManifest
    pages: number
    bytes: number
    first: string
}
export type ReportImport = Pick<ImportSummary, 'start' | 'importId'> & {
    summary?: Pick<ImportSummary, 'mode' | 'trigger' | 'outcome' | 'exported'>
}
export type SaveOutcome = 'cancelled' | 'saved' | 'unavailable' | 'failed'
const reportPage = z.strictObject({ id: z.uuid(), index: z.int().nonnegative() })

// These requests are deliberately separate from the desktop channel table.
// Neither preload should acquire new capabilities when the other one grows.
export const viewerRequests = {
    reportImports: defineIpcRequest<{ rows: ReportImport[]; partial: boolean }>()({
        channel: 'viewer:report-imports',
    }),
    prepareReport: defineIpcRequest<ReportPreview>()({
        channel: 'viewer:report-preview',
        input: reportSelectionSchema,
    }),
    reportPage: defineIpcRequest<string>()({ channel: 'viewer:report-page', input: reportPage }),
    discardReport: defineIpcRequest()({ channel: 'viewer:report-discard', input: z.uuid() }),
    saveReport: defineIpcRequest<SaveOutcome>()({ channel: 'viewer:report-save', input: z.uuid() }),
    read: defineIpcRequest<ViewerSnapshot>()({ channel: 'viewer:read', input: cursor.nullable() }),
    traffic: defineIpcRequest<BandcampView>()({
        channel: 'viewer:traffic',
        input: z.int().nonnegative().nullable(),
    }),
    copyEvent: defineIpcRequest()({ channel: 'viewer:copy-event', input: recordSchema }),
    pin: defineIpcRequest()({ channel: 'viewer:pin', input: z.boolean() }),
    logDiagnostic: defineIpcRequest()({ channel: 'viewer:log', input: rendererDiagnosticSchema }),
}
export type ViewerApi = {
    [K in keyof typeof viewerRequests]: (
        ...args: PayloadArgs<PayloadOf<(typeof viewerRequests)[K]>>
    ) => Promise<ResponseOf<(typeof viewerRequests)[K]>>
}
