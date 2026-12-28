import { fromPartial } from '@total-typescript/shoehorn'
import type { TrafficInterval } from '@release-maestro/core'
import { mergeTraffic } from './bandcamp.component'
import type { BandcampView } from '@release-maestro/core'
import { buckets } from './traffic-chart.component'

it('combines hourly starts across sessions and marks a late 429 in its own UTC interval', () => {
    const now = Date.UTC(2026, 9, 2, 0, 0, 5)
    const points = [
        fromPartial<TrafficInterval>({ start: now - 3600000, purpose: 'feed', starts: 3, rateLimited: 0 }),
        fromPartial<TrafficInterval>({ start: now - 3600000, purpose: 'import', starts: 5, rateLimited: 2 }),
        fromPartial<TrafficInterval>({ start: now, purpose: 'import', starts: 0, rateLimited: 1 }),
        fromPartial<TrafficInterval>({
            start: now - 86400000,
            purpose: 'preview',
            starts: 1,
            rateLimited: 0,
        }),
    ]
    const rows = buckets(points, now, false)
    expect(rows.reduce((total, row) => total + row.starts, 0)).toBe(8)
    expect(rows.slice(-2)).toMatchObject([
        { feed: 3, import: 5, starts: 8, limited: 2 },
        { starts: 0, limited: 1 },
    ])
    expect(buckets(points, now, true).slice(-2)).toMatchObject([
        { starts: 9, limited: 2 },
        { starts: 0, limited: 1 },
    ])
})

it('replaces only the matching mutable hour and keeps earlier sessions and summaries', () => {
    const active = { kind: 'traffic', purpose: 'import', start: 0, sessionId: 'a', starts: 1 } as const
    const earlier = { ...active, sessionId: 'b' }
    const summary = { kind: 'import' } as const
    const before = fromPartial<BandcampView>({ data: { history: [earlier, summary, active] } })
    const update = { ...active, starts: 2 }
    const next = fromPartial<BandcampView>({ data: { history: [update], updateIntervals: true } })
    expect(mergeTraffic(before, next).data?.history).toEqual([earlier, summary, update])
})
