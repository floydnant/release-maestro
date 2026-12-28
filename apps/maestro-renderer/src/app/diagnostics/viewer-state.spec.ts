import { fromPartial } from '@total-typescript/shoehorn'
import type { DiagnosticRecord, ViewerApi, ViewerSnapshot } from '@release-maestro/core'
import { firstValueFrom, take, toArray } from 'rxjs'
import { followViewer } from './viewer-state'
import { matches, emptyFilters } from './diagnostic-table.component'
import { groupProblems, outcome } from './overview.component'

const entry: DiagnosticRecord = {
    v: 1,
    version: '1.0.0',
    time: 100,
    observed: 105,
    source: 'main',
    scope: 'library',
    level: 'warn',
    event: 'library.scan.finished',
    sessionId: 'a',
    seq: 7,
    fields: { scanId: 10, outcome: 'completed', durationMs: 53, coverFailureCount: 4 },
}
const page: ViewerSnapshot = {
    cursor: { generation: 0, offset: 101, revision: 0 },
    records: [entry],
    more: true,
    dropped: 0,
    gap: false,
    active: [],
    sessionId: 'a',
    pinned: false,
}
describe('Diagnostics viewer', () => {
    it('combines history with live events once per session and sequence and signals dropped data', async () => {
        const read = jest
            .fn()
            .mockResolvedValueOnce(page)
            .mockResolvedValueOnce({
                ...page,
                more: false,
                records: [entry, { ...entry, sessionId: 'b' }],
                dropped: 2,
            })
        const api = fromPartial<ViewerApi>({ read })
        const [history, live] = await firstValueFrom(followViewer(api).pipe(take(2), toArray()))
        expect(read).toHaveBeenLastCalledWith(page.cursor)
        expect(history?.rows).toEqual([entry])
        expect(live?.rows.map(r => r.sessionId)).toEqual(['b', 'a'])
        expect(live?.gap).toBe(true)
    })
    it('replaces expired generations before appending older pages', async () => {
        const read = jest
            .fn()
            .mockResolvedValueOnce(page)
            .mockResolvedValueOnce({ ...page, reset: true, gap: true, records: [{ ...entry, seq: 100 }] })
            .mockResolvedValueOnce({ ...page, older: true, records: [{ ...entry, seq: 99 }] })
        const states = await firstValueFrom(
            followViewer(fromPartial<ViewerApi>({ read })).pipe(take(3), toArray()),
        )
        expect(states[2]?.rows.map(row => row.seq)).toEqual([100, 99])
        expect(states[2]?.gap).toBe(true)
    })
    it('can retry from the beginning after a read failure and distinguishes an empty log', async () => {
        const read = jest
            .fn()
            .mockRejectedValueOnce(new Error())
            .mockResolvedValueOnce({ ...page, records: [], more: false })
        const viewer = followViewer(fromPartial<ViewerApi>({ read }))
        expect(await firstValueFrom(viewer)).toMatchObject({ unavailable: true })
        expect(await firstValueFrom(viewer)).toMatchObject({ unavailable: false, rows: [] })
        expect(read.mock.calls).toEqual([[null], [null]])
    })
    it('groups within an operation and keeps partial problems visible alongside completion', () => {
        expect(outcome({ ...entry, fields: { ...entry.fields, durationMs: 125340 } })).toEqual({
            title: 'Library scan · completed',
            details: '125,340 ms · 4 cover errors',
        })
        expect(
            groupProblems([entry, { ...entry, seq: 6 }, { ...entry, sessionId: 'b' }]).map(g => g.count),
        ).toEqual([2, 1])
        const filter = { ...emptyFilters, Session: 'a', query: 'coverfailure', operation: 'scan 10' }
        expect(matches(entry, filter)).toBe(true)
        const chain = { ...emptyFilters, operation: 'chain 1' }
        expect(matches({ ...entry, fields: { chainId: 1 } }, chain)).toBe(true)
        expect(matches({ ...entry, fields: { chainId: 10 } }, chain)).toBe(false)
        expect(
            matches({ ...entry, fields: { itemId: 'release' } }, { ...emptyFilters, operation: 'release' }),
        ).toBe(true)
        expect(matches(entry, { ...filter, operation: 'scan 1' })).toBe(false)
        expect(matches(entry, { ...filter, Session: 'b' })).toBe(false)
    })
})
