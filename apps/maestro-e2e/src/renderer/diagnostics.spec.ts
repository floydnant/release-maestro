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
                        // Replacing only the backup reseeds unchanged current rows over IPC.
                        const reset = mode === 'burst' && cursor?.offset === 201
                        const start = reset ? 0 : (cursor?.offset ?? 0)
                        return {
                            sessionId: 'session',
                            pinned: false,
                            active: [],
                            more: false,
                            gap: mode === 'burst',
                            reset,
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
                    traffic: async () => {
                        throw new Error('Unavailable')
                    },
                    pin: async () => undefined,
                    logDiagnostic: async () => undefined,
                    copyEvent: async () => {
                        throw new Error('Clipboard unavailable')
                    },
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
            await page.keyboard.press('Escape')
            await expect(details).toHaveCount(0)
            await expect(item).toBeFocused()
            await item.press('Enter')
            await expect(details.getByRole('button', { name: 'Copy event' })).toBeFocused()
            await page.keyboard.press('Enter')
            const status = details.getByRole('status')
            await expect(status).toHaveText('Could not copy. Select the text instead.')
            // A screen-reader-only live region still has a one-pixel box.
            await expect.poll(async () => (await status.boundingBox())?.height ?? 0).toBeGreaterThan(1)
            await page.keyboard.press('Escape')
            await expect(item).toBeFocused()
            await item.press('Enter')
            await expect(details).toBeInViewport()
            const region = page.getByRole('region', { name: 'Events' })
            await item.focus()
            await region.evaluate(element => (element.scrollTop = 720))
            await expect(region).toBeFocused()
            await mode('error')
            const retry = page.getByRole('button', { name: 'Retry' })
            await expect(retry).toBeVisible()
            await expect(details).toContainText('app.event.201')
            await retry.focus()
            await mode('burst')
            await page.keyboard.press('Enter')
            await expect(page.getByRole('button', { name: 'Logs' })).toBeFocused()
            await expect(page.getByRole('button', { name: 'Resume · 1 new' })).toBeVisible()
            await expect(page.getByText(/Some events expired/)).toBeVisible()
            await expect(details).toContainText('app.event.201')
            await expect(details).toBeInViewport()
            await region.evaluate(element => (element.scrollTop = 0))
            await expect(item).toHaveAttribute('aria-expanded', 'true')
            await mode('older')
            await page.getByRole('searchbox').fill('app.event.203')
            await expect(page.getByRole('button', { name: 'app.event.203', exact: true })).toBeVisible()
            await page.getByRole('button', { name: 'Resume · 0 new' }).click()
            await page.getByRole('searchbox').fill('app.event.100')
            await expect(page.getByRole('button', { name: 'app.event.100', exact: true })).toBeInViewport()
        },
    )
}

test('Overview updates outcomes during keyboard navigation and clears a previous drill-down', async ({
    page,
}) => {
    await page.addInitScript(() => {
        let active = true
        Reflect.set(window, 'stopScan', () => {
            active = false
        })
        let burst = 0
        Reflect.set(window, 'burst', (count: number) => {
            burst = count
        })
        let reseed = false
        Reflect.set(window, 'rotate', () => {
            reseed = true
        })
        let finished = false
        Reflect.set(window, 'finish', () => {
            finished = true
        })
        const diagnostics: ViewerApi = {
            read: async (cursor): Promise<ViewerSnapshot> => {
                const reset = reseed
                reseed = false
                const events = [
                    'feed.retry',
                    'renderer.console',
                    ...(finished ? ['feed.retry', 'library.scan.finished'] : []),
                    ...Array.from({ length: burst }, (_, i) => 'problem.' + (i < 11 ? i : i - 11)),
                ]
                return {
                    sessionId: 'session',
                    pinned: false,
                    active: active
                        ? [{ operation: 'scan 1', phase: 'Scanning', label: 'Library scan', startedAt: 1 }]
                        : [],
                    more: false,
                    gap: reset,
                    reset,
                    dropped: 0,
                    cursor: { generation: 0, offset: events.length, revision: events.length },
                    records: events
                        .map((event, i) => ({
                            event,
                            v: 1 as const,
                            version: '1.0.0',
                            time: i,
                            observed: i,
                            seq: i + 1,
                            source: 'main' as const,
                            scope: 'app',
                            fields: { durationMs: 14, scanId: 1, outcome: 'completed' },
                            level: 'warn' as const,
                            sessionId: 'session',
                        }))
                        .slice(reset ? 0 : (cursor?.offset ?? 0)),
                }
            },
            traffic: async () => {
                throw new Error('Unavailable')
            },
            pin: async () => undefined,
            logDiagnostic: async () => undefined,
            copyEvent: async () => undefined,
        }
        Reflect.set(window, 'diagnostics', diagnostics)
    })
    await page.goto('/')
    await page.getByRole('button', { name: /Library scan/ }).focus()
    await page.evaluate(() => Reflect.get(window, 'stopScan')())
    await expect(page.getByRole('heading', { name: 'Active now' })).toBeFocused()
    const warning = page.getByRole('button', { name: /renderer.console/ })
    await warning.focus()
    await warning.dispatchEvent('focusout', { bubbles: true, relatedTarget: null })
    await page.evaluate(() => Reflect.get(window, 'finish')())
    await expect(page.getByText(/Library scan · completed/)).toBeVisible()
    await warning.press('Tab')
    const retry = page.getByRole('button', { name: /feed.retry/ })
    await expect(retry).toBeFocused()
    await retry.press('Enter')
    await expect(page.getByRole('searchbox')).toBeFocused()
    const operation = page.getByRole('textbox', { name: 'Operation' })
    await expect(operation).toHaveValue('scan 1')
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await page.getByRole('button', { name: 'Overview' }).click()
    await page.keyboard.press('ControlOrMeta+f')
    await expect(operation).toHaveValue('')

    await page.getByRole('button', { name: 'Overview' }).click()
    const outcome = page.getByRole('button', { name: /Library scan · completed/ })
    await outcome.focus()
    await page.evaluate(() => Reflect.get(window, 'rotate')())
    await expect(page.getByText(/Some events expired/)).toBeVisible()
    await expect(outcome).toBeFocused()
    await page.evaluate(() => Reflect.get(window, 'burst')(10))
    const last = page.getByRole('button', { name: /problem[.]0/ })
    await last.focus()
    await page.evaluate(() => Reflect.get(window, 'burst')(11))
    const latest = page.getByRole('button', { name: /Show latest problems · problem[.]10/ })
    await expect(latest).toBeVisible()
    await expect(last).toBeFocused()
    await last.press('Tab')
    await expect(latest).toBeFocused()
    // All ten held groups recur. The new group drops out again before the reader clicks.
    await page.evaluate(() => Reflect.get(window, 'burst')(21))
    await expect(page.getByRole('heading', { name: 'Recent problems' })).toBeFocused()
    await page.evaluate(() => Reflect.get(window, 'burst')(22))
    await latest.click()
    await expect(page.getByRole('button', { name: /warn.*problem[.]10/ })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Recent problems' })).toBeFocused()
})
