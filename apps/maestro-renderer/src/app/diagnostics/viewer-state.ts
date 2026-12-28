import {
    type LogCursor,
    type DiagnosticRecord,
    type ViewerApi,
    type ViewerSnapshot,
} from '@release-maestro/core'
import {
    catchError,
    defer,
    expand,
    of,
    scan,
    switchMap,
    timer,
    NEVER,
    type Observable,
    race,
    take,
} from 'rxjs'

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
function stream(api: ViewerApi, retry: Observable<void>) {
    const seen = new Set<string>()
    const key = (entry: DiagnosticRecord) => entry.sessionId + ':' + entry.seq
    const pull = (cursor: LogCursor | null) => defer(() => api.read(cursor)).pipe(catchError(() => of(null)))
    let cursor: LogCursor | null = null
    return pull(null).pipe(
        expand(page => {
            if (page) cursor = page.cursor
            const wait =
                !page || page.logsUnavailable
                    ? race(timer(2000), retry.pipe(take(1)))
                    : timer(page.more ? 0 : 250)
            return wait.pipe(switchMap(() => pull(cursor)))
        }, 1),
        scan((state: ViewerState, snapshot): ViewerState => {
            if (!snapshot) return { ...state, unavailable: true }
            const next = snapshot.records.filter(record => {
                const id = key(record)
                if (seen.has(id)) return false
                seen.add(id)
                return true
            })
            const rows = next.length
                ? snapshot.older
                    ? [...state.rows, ...next.reverse()]
                    : [...next.reverse(), ...state.rows]
                : state.rows
            let gap =
                state.gap ||
                snapshot.gap ||
                snapshot.dropped > 0 ||
                next.some(r => r.event === 'diagnostics.lost')
            if (rows.length > maxRecords) {
                gap = true
                for (const expired of rows.splice(maxRecords)) seen.delete(key(expired))
            }
            return { snapshot, rows, gap, unavailable: !!snapshot.logsUnavailable }
        }, empty),
    )
}
export function followViewer(api: ViewerApi | undefined, retry: Observable<void> = NEVER) {
    return api ? defer(() => stream(api, retry)) : of({ ...empty, unavailable: true })
}
