import { emptySongQuery, type EmailImportProgressUpdate, type HydratedFeedItem } from '@release-maestro/core'
import { expect, test } from '@playwright/test'
import { createHydratedRelease, createRendererScenario, respond, scenarioBuilder } from '../scenario-harness'

declare global {
    interface Window {
        scenarioProgress: EmailImportProgressUpdate[]
    }
}

test.describe('renderer scenario preload API', () => {
    test('returns authoritative settings from set and patch handlers', async ({ page }) => {
        const controller = await createRendererScenario(page, scenarioBuilder().build())

        const results = await page.evaluate(async () => {
            const setResult = await window.maestro.setSettings({
                library: { folders: ['/archive'], onboardingSkipped: true },
                emailPluginConfig: { APPLE_MAIL: { mailboxName: 'New Releases' } },
            })
            const patchResult = await window.maestro.patchSettings({
                library: { folders: ['/archive', '/usb'] },
                emailPluginConfig: { APPLE_MAIL: {} },
            })
            return { setResult, patchResult, require: typeof Reflect.get(window, 'require') }
        })

        expect(results).toEqual({
            setResult: {
                library: { folders: ['/archive'], onboardingSkipped: true },
                emailPluginConfig: { APPLE_MAIL: { mailboxName: 'New Releases' } },
            },
            patchResult: {
                library: { folders: ['/archive', '/usb'], onboardingSkipped: true },
                emailPluginConfig: { APPLE_MAIL: { mailboxName: 'New Releases' } },
            },
            require: 'undefined',
        })
        expect(await controller.lastCall('patch-settings')).toMatchObject({
            payload: { library: { folders: ['/archive', '/usb'] } },
        })
    })

    test('revives dates in canned, updated, and pending feed responses', async ({ page }) => {
        const releaseAt = (date: string) => {
            const release = createHydratedRelease()
            release.data.emailReceivedAt = new Date(date)
            return release
        }
        const initial = releaseAt('2026-07-01T12:34:56.000Z')
        const updated = releaseAt('2026-07-02T12:34:56.000Z')
        const pending = releaseAt('2026-07-03T12:34:56.000Z')
        const scenario = scenarioBuilder()
            .handler('load-feed', { kind: 'resolve', value: [initial] })
            .build()
        const controller = await createRendererScenario(page, scenario, '/home')

        const readDate = () =>
            page.evaluate(async () => {
                const response = await window.maestro.loadFeed({ index: 0, count: 1 })
                const date = Array.isArray(response) ? response[0]?.data.emailReceivedAt : undefined
                return date instanceof Date ? date.toISOString() : null
            })

        await expect(readDate()).resolves.toBe(initial.data.emailReceivedAt.toISOString())
        await controller.setHandler('load-feed', { kind: 'resolve', value: [updated] })
        await expect(readDate()).resolves.toBe(updated.data.emailReceivedAt.toISOString())

        const callsBefore = (await controller.calls('load-feed')).length
        await controller.setHandler('load-feed', { kind: 'pending' })
        const pendingResult = readDate()
        await expect.poll(async () => (await controller.calls('load-feed')).length).toBe(callsBefore + 1)
        await controller.resolvePending('load-feed', [pending])
        await expect(pendingResult).resolves.toBe(pending.data.emailReceivedAt.toISOString())
    })

    test('routes requests to the right Node responder, including named debug methods', async ({ page }) => {
        const seen: { path: string }[] = []
        const scenario = scenarioBuilder()
            .handler(
                'get-app-version',
                respond(page, 'version', () => '9.9.9-responder'),
            )
            .handler(
                'metadata:read',
                respond(page, 'echo-path', (request: { path: string }) => {
                    seen.push(request)
                    return { title: `Read ${request.path}` }
                }),
            )
            .build()
        await createRendererScenario(page, scenario)

        const results = await page.evaluate(async () => ({
            version: await window.maestro.getAppVersion(),
            first: await window.maestro.debug?.readMetadata({ path: '/music/a.mp3' }),
            second: await window.maestro.debug?.readMetadata({ path: '/music/b.mp3' }),
        }))

        expect(results).toEqual({
            version: '9.9.9-responder',
            first: { title: 'Read /music/a.mp3' },
            second: { title: 'Read /music/b.mp3' },
        })
        expect(seen).toEqual([{ path: '/music/a.mp3' }, { path: '/music/b.mp3' }])
    })

    test('preserves dates, undefined properties, and sparse arrays through a responder', async ({ page }) => {
        const seen: (string[] | undefined)[] = []
        const release = createHydratedRelease()
        release.data.links = new Array<HydratedFeedItem['data']['links'][number]>(4)
        release.data.links[3] = { title: 'Artist', url: 'https://example.test/artist', favicon: undefined }
        const scenario = scenarioBuilder()
            .handler(
                'load-feed',
                respond(page, 'sparse', (request: { excludedIds?: string[] }) => {
                    seen.push(request.excludedIds)
                    return [release]
                }),
            )
            .build()
        await createRendererScenario(page, scenario, '/home')

        const received = await page.evaluate(async () => {
            const excludedIds: string[] = new Array(4)
            excludedIds[3] = 'ignored'
            const response = await window.maestro.loadFeed({ index: 0, count: 1, excludedIds })
            const data = Array.isArray(response) ? response[0]?.data : undefined
            if (!data) throw new Error('Expected a release from the responder')
            return {
                emailDate: data.emailReceivedAt instanceof Date ? data.emailReceivedAt.toISOString() : null,
                linksLength: data.links.length,
                linkKeys: Object.keys(data.links),
                ownsFavicon: Object.hasOwn(data.links[3] ?? {}, 'favicon'),
                faviconIsUndefined: data.links[3]?.favicon === undefined,
            }
        })

        const excludedIds: string[] = new Array(4)
        excludedIds[3] = 'ignored'
        expect(seen).toStrictEqual([excludedIds])
        expect(received).toEqual({
            emailDate: release.data.emailReceivedAt.toISOString(),
            linksLength: 4,
            linkKeys: ['3'],
            ownsFavicon: true,
            faviconIsUndefined: true,
        })
    })

    test('serves the window a song catalog was asked for', async ({ page }) => {
        await createRendererScenario(page, scenarioBuilder().songCatalog(page, 1_000).build())

        const window40 = await page.evaluate(
            query => window.maestro.querySongs({ query, window: { offset: 40, limit: 3 } }),
            emptySongQuery(),
        )

        expect(window40).toMatchObject({ offset: 40, total: 1_000 })
        expect(window40.rows.map(row => row.title)).toEqual(['Row 40', 'Row 41', 'Row 42'])
        expect(window40.rows[0]).toMatchObject({
            id: 'song-40',
            present: true,
            artistCredit: [{ artistId: 'artist-1', creditedAs: 'Aurora Fields', joinPhrase: '' }],
        })
    })

    test('clamps a window that runs past the end of the catalog', async ({ page }) => {
        await createRendererScenario(page, scenarioBuilder().songCatalog(page, 5).build())

        const overrun = await page.evaluate(
            query => window.maestro.querySongs({ query, window: { offset: 3, limit: 50 } }),
            emptySongQuery(),
        )

        expect(overrun).toMatchObject({ offset: 3, total: 5 })
        expect(overrun.rows).toHaveLength(2)
    })

    test('records a named command and disposes a payload-only subscription', async ({ page }) => {
        const controller = await createRendererScenario(page, scenarioBuilder().build())
        await page.evaluate(() => {
            window.scenarioProgress = []
            const dispose = window.maestro.onEmailImportProgress(update => {
                window.scenarioProgress.push(update)
                dispose()
            })
            window.maestro.cancelEmailImport()
        })

        const first: EmailImportProgressUpdate = {
            phase: 'processing',
            current: 1,
            total: 2,
            message: 'First event',
            trigger: 'manual',
        }
        await controller.emit('email-import-progress', first)
        await controller.emit('email-import-progress', { ...first, current: 2, message: 'Second event' })

        expect(await controller.lastCall('email-import-abort')).toBeDefined()
        expect(await page.evaluate(() => window.scenarioProgress)).toEqual([first])
    })
})
