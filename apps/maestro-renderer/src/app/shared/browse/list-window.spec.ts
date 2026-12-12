import { listIndexAt, listRowTop, listWindowAt } from './list-window'

describe('grouped list geometry', () => {
    const groups = [0, 2]

    it('adds space at disc boundaries while keeping ordinary songs compact', () => {
        expect([0, 1, 2, 3].map(index => listRowTop(index, groups))).toEqual([0, 80, 120, 200])
        expect([0, 39, 40, 79, 80, 119, 120, 159, 160, 199].map(top => listIndexAt(top, groups))).toEqual([
            0, 0, 0, 0, 1, 1, 2, 2, 2, 2,
        ])
    })

    it('finds a bounded window deep in a large album, including after a disc heading', () => {
        const groups = [0, 250_000]
        const start = listRowTop(250_010, groups)
        expect(listWindowAt(start, 800, groups)).toEqual({ offset: 249_990, limit: 60 })
        expect(listRowTop(500_000, groups)).toBe(20_000_080)
    })

    it('includes headings before the loaded groups when restoring a deep window', () => {
        const top = listRowTop(1_100, [1_000, 1_100], 600)
        expect(top).toBe(1_100 * 40 + 601 * 40)
        expect(listWindowAt(top, 800, [1_000, 1_100], 600)).toEqual({ offset: 1_080, limit: 60 })
    })

    it('preserves ungrouped geometry', () => {
        expect(listRowTop(100)).toBe(4000)
        expect(listWindowAt(4000, 800)).toEqual({ offset: 80, limit: 60 })
    })
})
