import { importSummarySchema } from '@release-maestro/core'
import { randomUUID } from 'node:crypto'
import { ImportMeasurements } from './import-measurements'
import { BandcampRequestGate } from './bandcamp-request-gate'

describe('Import delay', () => {
    beforeEach(() => jest.useFakeTimers({ now: 1000000 }))
    afterEach(() => jest.useRealTimers())
    it('waits five seconds, partitions overlapping work once and stops on cancellation', () => {
        const notify = jest.fn()
        const run = new ImportMeasurements(randomUUID(), 'auto', jest.fn(), notify)
        jest.advanceTimersByTime(4999)
        expect(notify).not.toHaveBeenCalled()
        jest.advanceTimersByTime(1)
        expect(notify).toHaveBeenLastCalledWith(
            expect.objectContaining({ phase: 'reading', until: undefined }),
        )
        const gate = new BandcampRequestGate()
        const deadline = Date.now() + 10000
        run.policy({ ...gate.state, readyAt: deadline, windowStarts: 150 })
        for (let i = 1; i <= 8; i++) run.wait(i, 'queued')
        run.queue(false, 1, 18)
        expect(notify).toHaveBeenLastCalledWith(
            expect.objectContaining({ phase: 'capacity', until: deadline }),
        )
        jest.advanceTimersByTime(10000)
        run.wait(1, 'network')
        jest.advanceTimersByTime(1600)
        run.progress({ phase: 'cancelled' }, 'manual')
        const summary = run.snapshot()
        expect(summary).toMatchObject({
            outcome: 'cancelled',
            initialTrigger: 'auto',
            trigger: 'manual',
            maxHeld: 18,
            elapsed: { network: 1600, capacity: 10000, reading: 5000 },
            rateLimited: 0,
        })
        expect(Object.values(summary.elapsed).reduce((a, b) => a + b, 0)).toEqual(summary.end - summary.start)
        expect(notify).toHaveBeenLastCalledWith(null)
        expect(jest.getTimerCount()).toBe(0)
    })
    it('preserves resolved reuse after the original decision left the last thousand', () => {
        const remember = jest.fn()
        const run = new ImportMeasurements(randomUUID(), 'manual', remember, jest.fn())
        run.notification(
            ['a'],
            ['a'],
            () => 1,
            () => false,
        )
        run.resolved('a', 'parent')
        run.notification(
            Array.from({ length: 1000 }, (_, i) => 'other' + i),
            [],
            () => undefined,
            () => false,
        )
        run.notification(
            ['a'],
            [],
            () => 1,
            () => true,
        )
        run.committed('retained', ['a'])
        run.progress(
            { phase: 'completed', totalProcessed: 1002, totalImported: 1002, newlyImported: 1001 },
            'manual',
        )
        expect(remember).toHaveBeenLastCalledWith(
            expect.objectContaining({ lookup: 1, itemId: 'retained', result: 'shared' }),
        )
    })
    it('re-arms the five-second explanation after progress and preserves whole elapsed milliseconds', () => {
        const notify = jest.fn()
        const run = new ImportMeasurements(randomUUID(), 'manual', jest.fn(), notify)
        const until = Date.now() + 100000.5
        run.queue(false, 1, 1)
        run.wait(1, 'queued')
        run.policy({ ...new BandcampRequestGate().state, readyAt: until })
        jest.advanceTimersByTime(6000)
        expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'capacity' }))
        run.progress({ phase: 'finishing', current: 1, total: 3 }, 'manual')
        expect(notify).toHaveBeenLastCalledWith(null)
        jest.advanceTimersByTime(5000)
        expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'capacity' }))
        notify.mockClear()
        run.replay()
        expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'capacity', until }))
        jest.advanceTimersByTime(90000)
        run.progress({ phase: 'cancelled' }, 'manual')
        expect(importSummarySchema.parse(run.snapshot()).elapsed.capacity).toBe(100001)
    })
    it('announces an affecting cooldown immediately and keeps a held feed separate after expiry', () => {
        const notify = jest.fn()
        const run = new ImportMeasurements(randomUUID(), 'manual', jest.fn(), notify)
        const gate = new BandcampRequestGate()
        gate.rateLimited(null, 0)
        run.queue(false, 1, 1)
        run.wait(1, 'queued')
        run.policy({ ...gate.state, foregroundLeases: 1 })
        expect(notify).toHaveBeenLastCalledWith(
            expect.objectContaining({ phase: 'cooldown', until: Date.now() + 30000 }),
        )
        jest.advanceTimersByTime(33000)
        expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'feed', until: undefined }))
        run.progress({ phase: 'cancelled' }, 'manual')
        expect(run.snapshot().elapsed).toMatchObject({ cooldown: 30000, feed: 3000 })
    })
})
