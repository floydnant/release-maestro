import { expect, test } from '@playwright/test'
import type { ViewerApi, ViewerSnapshot } from '@release-maestro/core'
for (const [width, height] of [
    [720, 480],
    [1250, 850],
] as const) {
    test(
        'Diagnostics preserves the inspected event through retry and bursts at ' + width,
        async ({ page }) => {
            await page.setViewportSize({ width, height })
            await page.addInitScript(() => {
                let mode = 'empty'
                Reflect.set(window, 'setMode', (next: string) => {
                    mode = next
                })
                const diagnostics: ViewerApi = {
                    read: async (cursor): Promise<ViewerSnapshot> => {
                        if (mode === 'error') throw new Error('Unavailable')
                        const n = mode === 'empty' ? 0 : mode === 'older' ? 203 : mode === 'burst' ? 202 : 201
                        const start = cursor?.offset ?? 0
                        return {
                            sessionId: 'session',
                            pinned: false,
                            active: [],
                            more: false,
                            gap: mode === 'burst',
                            older: mode === 'older',
                            dropped: 0,
                            cursor: { generation: 0, offset: n, revision: n },
                            records: Array.from({ length: Math.max(0, n - start) }, (_, i) => ({
                                v: 1,
                                version: '1.0.0',
                                time: 100 + i,
                                observed: 101 + i,
                                seq: start + i + 1,
                                source: 'main',
                                scope: 'app',
                                fields: {},
                                event: 'app.event.' + (start + i + 1),
                                level: 'info',
                                sessionId: 'session',
                            })),
                        }
                    },
                    pin: async () => undefined,
                    logDiagnostic: async () => undefined,
                    copyEvent: async () => undefined,
                }
                Reflect.set(window, 'diagnostics', diagnostics)
            })
            await page.goto('/')
            const mode = (next: string) => page.evaluate(value => Reflect.get(window, 'setMode')(value), next)
            await expect(page.getByText('No scan or email import is running.')).toBeVisible()
            await page.getByRole('button', { name: 'Logs' }).click()
            await expect(page.getByText('No events recorded yet.')).toBeVisible()
            const pause = page.getByRole('button', { name: 'Pause' })
            await pause.focus()
            await page.keyboard.press('Enter')
            await expect(page.getByRole('button', { name: /Resume/ })).toBeFocused()
            await page.keyboard.press('Enter')
            await expect(pause).toBeFocused()
            await mode('first')
            const item = page.getByRole('button', { name: 'app.event.201', exact: true })
            await expect(item).toBeVisible()
            expect(await page.getByRole('row').count()).toBeLessThan(90)
            await item.click()
            const details = page.getByRole('complementary', { name: 'Event details' })
            await expect(details).toBeInViewport()
            await mode('error')
            const retry = page.getByRole('button', { name: 'Retry' })
            await expect(retry).toBeVisible()
            await expect(details).toContainText('app.event.201')
            await mode('burst')
            await retry.focus()
            await page.keyboard.press('Enter')
            await expect(page.getByRole('button', { name: 'Logs' })).toBeFocused()
            await expect(page.getByRole('button', { name: 'Resume · 1 new' })).toBeVisible()
            await expect(page.getByText(/Some events expired/)).toBeVisible()
            await expect(details).toContainText('app.event.201')
            await expect(details).toBeInViewport()
            await mode('older')
            await page.getByRole('searchbox').fill('app.event.203')
            await expect(page.getByRole('button', { name: 'app.event.203', exact: true })).toBeVisible()
            await page.getByRole('button', { name: 'Resume · 0 new' }).click()
            await page.getByRole('searchbox').fill('app.event.100')
            await expect(page.getByRole('button', { name: 'app.event.100', exact: true })).toBeInViewport()
        },
    )
}
