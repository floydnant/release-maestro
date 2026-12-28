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

// Main permits one traffic read. A section change can destroy a poll
// while its IPC call is still running. Share full reads or wait out a delta.
let pending: { full: boolean; page: ReturnType<ViewerApi['traffic']> } | undefined
export async function readTraffic(api: ViewerApi, revision: number | null): ReturnType<ViewerApi['traffic']> {
    while (pending) {
        if (pending.full) return pending.page
        await pending.page.catch(() => undefined)
    }
    const page = api.traffic(revision)
    pending = { full: revision === null, page }
    try {
        return await page
    } finally {
        pending = undefined
    }
}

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
    arrivals: number
    gap: boolean
    unavailable: boolean
}

export const empty: ViewerState = { rows: [], arrivals: 0, gap: false, unavailable: false }
const maxRecords = 65536
export const eventKey = (entry: DiagnosticRecord) => entry.sessionId + ':' + entry.seq
function stream(api: ViewerApi, retry: Observable<void>) {
    const seen = new Set<string>()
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
            if (snapshot.reset) seen.clear()
            const previous = snapshot.reset ? [] : state.rows
            const next = snapshot.records.filter(record => {
                const id = eventKey(record)
                if (seen.has(id)) return false
                seen.add(id)
                return true
            })
            const rows = next.length
                ? snapshot.older
                    ? [...previous, ...next.reverse()]
                    : [...next.reverse(), ...previous]
                : previous
            let gap =
                state.gap ||
                snapshot.gap ||
                snapshot.dropped > 0 ||
                next.some(r => r.event === 'diagnostics.lost')
            if (rows.length > maxRecords) {
                gap = true
                for (const expired of rows.splice(maxRecords)) seen.delete(eventKey(expired))
            }
            const arrivals = state.arrivals + (snapshot.older ? 0 : next.length)
            return { snapshot, rows, gap, arrivals, unavailable: !!snapshot.logsUnavailable }
        }, empty),
    )
}
export function followViewer(api: ViewerApi | undefined, retry: Observable<void> = NEVER) {
    return api ? defer(() => stream(api, retry)) : of({ ...empty, unavailable: true })
}
