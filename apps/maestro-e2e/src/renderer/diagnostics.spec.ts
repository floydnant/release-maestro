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
                    reportImports: async () => ({ rows: [], partial: false }),
                    prepareReport: async () => {
                        throw new Error('Unavailable')
                    },
                    reportPage: async () => {
                        throw new Error('Unavailable')
                    },
                    discardReport: async () => undefined,
                    saveReport: async () => 'unavailable',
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
            reportImports: async () => ({ rows: [], partial: false }),
            prepareReport: async () => {
                throw new Error('Unavailable')
            },
            reportPage: async () => {
                throw new Error('Unavailable')
            },
            discardReport: async () => undefined,
            saveReport: async () => 'unavailable',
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

test('Bandcamp follows a stalled import through a 429, a redirect and its exact request chain', async ({
    page,
}) => {
    await page.setViewportSize({ width: 720, height: 480 })
    await page.addInitScript(() => {
        const importId = '40687d20-ae63-4d23-8146-08fb1ca5924b'
        const sessionId = 'cd08a93f-c86b-4d4a-9b1d-3d33237d2954'
        const now = Date.parse('2026-10-12T15:26:34Z')
        let first = true
        let rejectBrowse = true
        let block = false
        Reflect.set(window, 'slowRead', () => {
            block = true
        })
        let single = false
        Reflect.set(window, 'resumeTraffic', () => {
            single = false
            first = false
            target = importId
        })
        let target: string | undefined
        Reflect.set(window, 'inspectOnce', () => {
            single = true
            target = importId
        })
        let fail = false
        let resume = () => undefined as void
        const failure = new Promise<void>(resolve => {
            resume = resolve
        })
        Reflect.set(window, 'releaseFailure', () => resume())
        Reflect.set(window, 'failAfterTarget', () => {
            target = importId
            fail = true
        })
        Reflect.set(window, 'inspectCurrent', () => {
            target = importId
        })
        const diagnostics: ViewerApi = {
            read: async cursor => {
                if (fail && !target) {
                    fail = false
                    await failure
                    throw new Error('Try again')
                }
                return {
                    sessionId,
                    pinned: false,
                    active: [],
                    more: false,
                    gap: false,
                    dropped: 0,
                    focusImport: (() => {
                        const current = target
                        target = undefined
                        return current
                    })(),
                    cursor: { generation: 0, offset: 2, revision: 1 },
                    records: [1, 10]
                        .map(chainId => ({
                            v: 1 as const,
                            seq: chainId,
                            sessionId,
                            time: now,
                            observed: now,
                            version: '1.0.0',
                            source: 'main' as const,
                            scope: 'bandcamp',
                            event: 'bandcamp.http.rate-limited',
                            level: 'warn' as const,
                            fields: { chainId, importId },
                        }))
                        .slice(cursor?.offset ?? 0),
                }
            },
            traffic: async () => {
                if (single && first) throw new Error('Second traffic read')
                if (single) first = true
                else if (first) {
                    first = false
                    throw new Error('Try again')
                }
                return {
                    now,
                    revision: 1,
                    gap: false,
                    evicted: 20,
                    delay: { importId, phase: 'cooldown', until: now + 30000 },
                    gate: {
                        epoch: 1,
                        cooldownUntil: now + 30000,
                        serverUntil: now + 10000,
                        backoffMs: 30000,
                        foregroundLeases: 0,
                        policyChange: { reason: 'rate-limit', at: now },
                        backgroundIntervalMs: 3000,
                        backgroundLimit: 1,
                        activeForeground: 0,
                        activeBackground: 0,
                        queued: 1,
                        queuedByPurpose: { feed: 0, preview: 0, import: 1 },
                        budgetReadyAt: 0,
                        windowStarts: 2,
                        windowLimit: 112,
                        readyAt: now + 32000,
                        quietUntil: 0,
                    },
                    active: {
                        v: 1,
                        kind: 'import',
                        sessionId,
                        importId,
                        start: now - 12000,
                        end: now,
                        trigger: 'manual',
                        initialTrigger: 'auto',
                        mode: 'incremental',
                        outcome: 'running',
                        checkpoint: 'pending',
                        total: 20,
                        exported: 20,
                        skipped: 0,
                        unrecognized: 0,
                        announcements: 20,
                        purchases: 0,
                        lookups: 1,
                        shared: 0,
                        stored: 0,
                        parents: 0,
                        keptLinks: 0,
                        saved: 0,
                        items: 0,
                        newlyImported: null,
                        retries: 0,
                        starts: 2,
                        rateLimited: 1,
                        cacheHits: 0,
                        queueMs: 200,
                        networkMs: 1000,
                        orderedWaitMs: 11000,
                        maxHeld: 19,
                        elapsed: {
                            reading: 1000,
                            network: 1000,
                            capacity: 0,
                            feed: 0,
                            cooldown: 10000,
                            saving: 0,
                            resolving: 0,
                            checkpoint: 0,
                        },
                    },
                    data: {
                        history: [
                            {
                                v: 1,
                                kind: 'traffic',
                                sessionId,
                                purpose: 'import',
                                start: now,
                                end: now,
                                starts: 2,
                                admissions: 2,
                                refused: 0,
                                cacheHits: 0,
                                afterAdmission: 0,
                                responses: 2,
                                rateLimited: 1,
                                cooldowns: 1,
                                redirects: 1,
                                retries: 0,
                                failed: 1,
                                finished: 2,
                                queueMs: 200,
                                durationMs: 1000,
                                affected: 0,
                            },
                        ],
                        decisions: [
                            { importId, notification: 1, lookup: 1, result: 'pending' },
                            { importId, notification: 2, lookup: 0, result: 'direct' },
                        ],
                        requests: [...Array<number>(29).fill(503), 302, 429].map((status, hop) => ({
                            status,
                            importId: status === 503 ? undefined : importId,
                            startedAt: now,
                            id: hop + 1,
                            chainId: 1,
                            hop,
                            retry: 0,
                            purpose: status === 503 ? ('preview' as const) : ('import' as const),
                            lookup: 1,
                            host: 'custom' as const,
                            queueWaitMs: 100,
                            epoch: 0,
                            durationMs: 500,
                            failed: status >= 400,
                            retryAfterMs: hop ? 10000 : null,
                            url: status === 429 ? 'https://demo.invalid/album/northern-lights' : undefined,
                            redirectTo: status === 302 ? 'https://demo.invalid/album/demo' : undefined,
                        })),
                    },
                }
            },
            pin: async () => undefined,
            logDiagnostic: async () => undefined,
            copyEvent: async () => undefined,
            reportImports: async () => {
                if (rejectBrowse) {
                    rejectBrowse = false
                    throw new Error('Try again')
                }
                if (block) {
                    await new Promise<void>(resolve => Reflect.set(window, 'finishRead', resolve))
                    block = false
                }
                return {
                    rows: [
                        {
                            importId,
                            start: now,
                            summary: {
                                mode: 'incremental',
                                trigger: 'manual',
                                outcome: 'running',
                                exported: 20,
                            },
                        },
                        { importId: 'cebc66bd-3f2a-4710-a15f-78378d07d25e', start: now - 600000 },
                    ],
                    partial: false,
                }
            },
            prepareReport: async () => {
                throw new Error('Unavailable')
            },
            reportPage: async () => {
                throw new Error('Unavailable')
            },
            discardReport: async () => undefined,
            saveReport: async () => 'unavailable',
        }
        Reflect.set(window, 'diagnostics', diagnostics)
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Bandcamp', exact: true }).click()
    await page.getByRole('button', { name: 'Retry' }).press('Enter')
    await expect(page.getByRole('button', { name: 'Gate' })).toBeFocused()
    await expect(page.getByText('2 local admissions')).toBeVisible()
    await expect(page.getByText(/Slowed after HTTP 429/)).toBeVisible()
    await page.getByRole('button', { name: 'Traffic' }).click()
    const latest = page.getByRole('button', { name: /2 starts · 1 HTTP 429 response/ })
    await page.getByRole('button', { name: '24 hours' }).press('Tab')
    await expect(page.getByRole('button', { name: '30 days' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(latest).toBeFocused()
    await latest.press('ArrowLeft')
    await expect(latest).toHaveAttribute('aria-pressed', 'false')
    await page.keyboard.press('End')
    await expect(latest).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('group', { name: 'HTTP starts by interval' }).locator(':focus')).toHaveCount(
        0,
    )
    const bars = page.getByRole('group', { name: 'HTTP starts by interval' }).getByRole('button')
    // Tab can reach the old interval before the range change renders. The last day
    // and the midnight hour share a start time but represent different intervals.
    for (const [range, count] of [
        ['30 days', 30],
        ['24 hours', 24],
    ] as const) {
        const control = page.getByRole('button', { name: range })
        await control.focus()
        await control.evaluate(button => {
            button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
            document
                .querySelector<HTMLElement>('[aria-label="HTTP starts by interval"] [tabindex="0"]')
                ?.focus()
        })
        await expect(bars).toHaveCount(count)
        await expect(bars.last()).toBeFocused()
    }
    await page.keyboard.press('Home')
    await expect(bars.first()).toBeFocused()
    await page.getByRole('button', { name: 'Gate' }).click()
    await page.getByRole('button', { name: /Rate limited/ }).click()
    const disclosure = page.getByRole('button', { name: /incremental · manual/i })
    await expect(disclosure).toBeFocused()
    await disclosure.press('Enter')
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    await page.evaluate(() => Reflect.get(window, 'failAfterTarget')())
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    await disclosure.press('Enter')
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    await page.evaluate(() => Reflect.get(window, 'releaseFailure')())
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    await page.evaluate(() => Reflect.get(window, 'inspectCurrent')())
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(disclosure).toBeFocused()
    await expect(page.getByText('Up to 19 later emails held')).toBeVisible()
    await expect(page.getByRole('row', { name: /2 — direct/ })).toBeVisible()
    await page.getByRole('button', { name: 'Search requests' }).focus()
    await expect(disclosure).not.toBeInViewport()
    await page.evaluate(() => Reflect.get(window, 'inspectCurrent')())
    await expect(disclosure).toBeFocused()
    await expect(disclosure).toBeInViewport()
    await page.getByRole('button', { name: 'Search requests' }).click()
    await expect(page.getByRole('searchbox')).toBeFocused()
    await expect(
        page.getByRole('button', { name: /302 · import.*Redirect to.*album\/demo.*demo.invalid/ }),
    ).toBeVisible()
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    await page.getByRole('button', { name: 'More requests' }).press('Enter')
    const lastRequest = page
        .locator('[data-attempt]')
        .last()
        .getByRole('button', { name: /503 · preview/ })
    await expect(lastRequest).toBeFocused()
    await lastRequest.press('Enter')
    await expect(page.getByText('No linked event for this attempt.').last()).toBeVisible()
    await page.getByRole('searchbox').fill('429')
    const limited = page.getByRole('button', { name: /429 · import/ })
    await expect(limited).toContainText('album/northern-lights')
    await expect(limited).toContainText('Retry-After 10 s')
    await limited.press('Enter')
    await expect(limited).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByText('https://demo.invalid/album/northern-lights', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Related logs' }).click()
    await expect(page.getByRole('textbox', { name: 'Operation' })).toHaveValue('chain 1')
    await expect(page.getByRole('button', { name: 'bandcamp.http.rate-limited', exact: true })).toHaveCount(1)
    await page.evaluate(() => Reflect.get(window, 'inspectOnce')())
    await expect(disclosure).toBeFocused()
    await expect(page.getByText('Bandcamp history unavailable.', { exact: false })).toBeVisible()
    await page.evaluate(() => Reflect.get(window, 'resumeTraffic')())
    await expect(disclosure).toBeFocused()
    await page.getByRole('button', { name: 'Create report' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Create a support report' })).toBeFocused()
    const requestDetails = page.getByRole('switch', { name: 'Request details' })
    await expect(requestDetails).not.toBeChecked()
    await requestDetails.press('Space')
    await expect(requestDetails).toBeChecked()
    await expect(page.getByRole('button', { name: 'One import' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText(/Selected ·/)).toContainText('40687d20-ae63-4d23-8146-08fb1ca5924b')
    const browse = page.getByRole('button', { name: 'Browse imports' })
    await browse.press('Enter')
    await expect(page.getByText(/Could not read history/)).toBeVisible()
    await expect(browse).toBeFocused()
    await expect(page.getByText(/Selected ·/)).toContainText('40687d20-ae63-4d23-8146-08fb1ca5924b')
    await browse.press('Enter')
    await expect(page.getByRole('group', { name: 'Available imports' })).toBeFocused()
    await page.getByRole('button', { name: /Log only/ }).press('Enter')
    await expect(page.getByText(/Selected ·/)).toContainText('cebc66bd')
    await page.getByRole('button', { name: 'Time range' }).press('Enter')
    const prepare = page.getByRole('button', { name: 'Preview report' })
    await expect(prepare).toBeDisabled()
    await page.getByLabel('From (local)').fill('2026-03-15T10:00')
    await page.getByLabel(/Until \(exclusive/).fill('2026-03-15T09:00')
    await expect(page.getByRole('alert')).toHaveText('Choose an end after the start.')
    await page.getByLabel(/Until \(exclusive/).fill('2026-03-15T11:00')
    await expect(prepare).toBeEnabled()
    await prepare.press('Enter')
    await expect(page.getByText(/Could not prepare/)).toBeVisible()
    await expect(prepare).toBeFocused()
    await page.evaluate(() => Reflect.get(window, 'slowRead')())
    await page.getByRole('button', { name: 'One import' }).click()
    await expect(page.getByText('Reading import history…')).toBeVisible()
    await page.getByRole('button', { name: 'Bandcamp', exact: true }).click()
    await page.evaluate(() => Reflect.get(window, 'finishRead')())
    await expect(page.getByText('2 local admissions')).toBeVisible()
})
