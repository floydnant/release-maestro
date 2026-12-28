import { type DiagnosticRecord, type ViewerApi, type ViewerSnapshot } from '@release-maestro/core'
import { catchError, defer, expand, of, scan, switchMap, timer } from 'rxjs'

export function operation(record: DiagnosticRecord) {
    const { importId, scanId, requestId, playbackId } = record.fields
    if (importId) return String(importId)
    if (scanId != null) return 'scan ' + scanId
    if (playbackId != null) return 'playback ' + playbackId
    return String(requestId ?? '')
}

export interface ViewerState {
    snapshot?: ViewerSnapshot
    rows: DiagnosticRecord[]
    gap: boolean
    unavailable: boolean
}

export const empty: ViewerState = { rows: [], gap: false, unavailable: false }
const maxRecords = 65536
function stream(api: ViewerApi) {
    const seen = new Set<string>()
    const key = (entry: DiagnosticRecord) => entry.sessionId + ':' + entry.seq
    return defer(() => api.read(null)).pipe(
        // Start another pull only after the previous bounded page arrived.
        expand(page => timer(page.more ? 0 : 250).pipe(switchMap(() => api.read(page.cursor))), 1),
        scan((state: ViewerState, snapshot): ViewerState => {
            const next = snapshot.records.filter(record => {
                const id = key(record)
                if (seen.has(id)) return false
                seen.add(id)
                return true
            })
            const rows = next.length ? [...next.reverse(), ...state.rows] : state.rows
            let gap =
                state.gap ||
                snapshot.gap ||
                snapshot.dropped > 0 ||
                next.some(r => r.event === 'diagnostics.lost')
            if (rows.length > maxRecords) {
                gap = true
                for (const expired of rows.splice(maxRecords)) seen.delete(key(expired))
            }
            return { snapshot, rows, gap, unavailable: false }
        }, empty),
        catchError(() => of({ ...empty, unavailable: true })),
    )
}
export function followViewer(api: ViewerApi | undefined) {
    return api ? defer(() => stream(api)) : of({ ...empty, unavailable: true })
}
