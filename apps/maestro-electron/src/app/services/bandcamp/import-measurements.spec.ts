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
