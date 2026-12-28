import { z } from 'zod'
import { defineIpcRequest, type PayloadArgs, type PayloadOf, type ResponseOf } from '../ipc/ipc-contract'
import { type DiagnosticRecord, rendererDiagnosticSchema } from './diagnostic-log'

const cursor = z.strictObject({
    generation: z.number().int(),
    offset: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
})
export type LogCursor = z.infer<typeof cursor>
export interface LogPage {
    cursor: LogCursor
    records: DiagnosticRecord[]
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
export interface ViewerSnapshot extends LogPage {
    active: ActiveOperation[]
    sessionId: string
    pinned: boolean
}

// These requests are deliberately separate from the desktop channel table.
// Neither preload should acquire new capabilities when the other one grows.
export const viewerRequests = {
    read: defineIpcRequest<ViewerSnapshot>()({ channel: 'viewer:read', input: cursor.nullable() }),
    pin: defineIpcRequest()({ channel: 'viewer:pin', input: z.boolean() }),
    logDiagnostic: defineIpcRequest()({ channel: 'viewer:log', input: rendererDiagnosticSchema }),
}
export type ViewerApi = {
    [K in keyof typeof viewerRequests]: (
        ...args: PayloadArgs<PayloadOf<(typeof viewerRequests)[K]>>
    ) => Promise<ResponseOf<(typeof viewerRequests)[K]>>
}
