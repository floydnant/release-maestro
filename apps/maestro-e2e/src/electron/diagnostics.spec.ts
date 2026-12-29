import type { ViewerApi } from '@release-maestro/core'
import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { launchReleaseMaestro } from './launch-release-maestro'

declare global {
    interface Window {
        diagnostics?: ViewerApi
    }
}

test('keeps named diagnostics private and flushes through app shutdown', async ({}, testInfo) => {
    const directory = testInfo.outputPath('profile')
    await mkdir(directory, { recursive: true })
    const app = await launchReleaseMaestro(directory, testInfo)
    const sourceTime = Date.now() - 4000
    try {
        const page = await app.firstWindow()
        await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
        await page.evaluate(async time => {
            await window.maestro.logDiagnostic({
                event: 'feed.retry',
                scope: 'feed',
                time,
                level: 'warn',
                fields: {
                    attempt: 2,
                    subject: 'Never persist private mail',
                    url: 'https://private.invalid/?key=secret',
                },
            })
            for (let i = 0; i < 3; i++) console.warn('NG0913: Never persist private mail')
            console.warn('[feed] feed.retry')
        }, sourceTime)
        await expect(
            page.evaluate(() => Reflect.apply(window.maestro.logDiagnostic, null, [{ event: 'app.start' }])),
        ).rejects.toThrow()
    } finally {
        await app.close()
    }
    const log = await readFile(join(directory, 'log', 'main.log'), 'utf8')
    expect(log).not.toMatch(/Never persist|private.invalid|secret|diagnostics.lost/)
    const events = log
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    expect(events).toContainEqual(expect.objectContaining({ event: 'app.cleanup.completed' }))
    expect(events).toContainEqual(
        expect.objectContaining({
            v: 1,
            event: 'feed.retry',
            source: 'renderer',
            time: sourceTime,
            observed: expect.any(Number),
            fields: { window: 'main', attempt: 2 },
        }),
    )
    expect(
        events.filter(event => event.event === 'renderer.console').map(event => event.fields.repeated),
    ).toEqual([0, 2])
    expect(await readFile(join(directory, 'log', 'README.md'), 'utf8')).toContain('sessionId')
})

test('Diagnostics is a single isolated observer across focus, pause and reload', async ({}, testInfo) => {
    const directory = testInfo.outputPath('profile')
    await mkdir(directory, { recursive: true })
    const app = await launchReleaseMaestro(directory, testInfo)
    try {
        const main = await app.firstWindow()
        await expect(main.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
        await main.evaluate(() => {
            let plays = 0
            HTMLMediaElement.prototype.play = async () => {
                plays++
            }
            Reflect.set(window, 'plays', () => plays)
        })
        const scan = await main.evaluate(() => window.maestro.getScanStatus())
        const opened = app.waitForEvent('window')
        await main.keyboard.press('ControlOrMeta+Shift+KeyD')
        const viewer = await opened
        await expect(viewer.getByRole('heading', { name: 'Diagnostics' })).toBeVisible()
        expect(
            await viewer.evaluate(() => ({
                desktop: typeof window.maestro,
                viewer: Object.keys(window.diagnostics ?? {}).sort(),
            })),
        ).toEqual({
            desktop: 'undefined',
            viewer: [
                'copyEvent',
                'discardReport',
                'logDiagnostic',
                'pin',
                'prepareReport',
                'read',
                'reportImports',
                'reportPage',
                'saveReport',
                'traffic',
            ],
        })
        await main.evaluate(() => window.maestro.openDiagnostics())
        expect(app.windows()).toHaveLength(2)
        const pin = viewer.getByRole('button', { name: 'Always on top' })
        await pin.click()
        await expect(pin).toHaveAttribute('aria-pressed', 'true')
        const importId = '40687d20-ae63-4d23-8146-08fb1ca5924b'
        await main.evaluate(id => window.maestro.inspectImport(id), importId)
        await expect(viewer.getByText('That import is no longer available.')).toBeVisible()
        await viewer.getByRole('button', { name: 'Traffic', exact: true }).click()
        await expect(
            viewer.getByRole('button', { name: /UTC · 0 starts · 0 HTTP 429 responses/ }),
        ).toHaveCount(24)
        await viewer.getByRole('button', { name: '30 days', exact: true }).click()
        await expect(
            viewer.getByRole('button', { name: /UTC · 0 starts · 0 HTTP 429 responses/ }),
        ).toHaveCount(30)
        await viewer.keyboard.press('ControlOrMeta+f')
        const search = viewer.getByRole('searchbox', { name: 'Search logs' })
        await expect(search).toBeFocused()
        await search.fill('app.start')
        const entry = viewer.getByRole('button', { name: 'app.start', exact: true })
        await entry.click()
        await expect(viewer.getByRole('complementary', { name: 'Event details' })).toBeVisible()
        await app.evaluate(({ clipboard }) => {
            // Exercise the real sandbox bridge without changing the host clipboard.
            clipboard.writeText = async text => {
                Reflect.set(globalThis, 'copiedEvent', text)
            }
        })
        await viewer.getByRole('button', { name: 'Copy event' }).click()
        await expect(viewer.getByText('Copied', { exact: true })).toBeVisible()
        expect(await app.evaluate(() => JSON.parse(Reflect.get(globalThis, 'copiedEvent')).event)).toBe(
            'app.start',
        )
        await search.fill('feed.retry')
        await main.evaluate(() =>
            window.maestro.logDiagnostic({
                event: 'feed.retry',
                scope: 'feed',
                time: Date.now(),
                level: 'warn',
                fields: { attempt: 2, subject: 'private mail' },
            }),
        )
        await expect(viewer.getByRole('button', { name: 'Resume · 1 new' })).toBeVisible()
        await viewer.getByRole('button', { name: /Resume/ }).click()
        await viewer.getByRole('button', { name: 'feed.retry', exact: true }).click()
        await expect(viewer.getByText('private mail')).toHaveCount(0)
        await viewer.reload()
        await expect(viewer.getByRole('button', { name: 'feed.retry', exact: true })).toHaveCount(1)
        await main.bringToFront()
        await viewer.bringToFront()
        await main.bringToFront()
        expect(await main.evaluate(() => Reflect.get(window, 'plays')())).toBe(0)
        expect(await main.evaluate(() => window.maestro.getScanStatus())).toEqual(scan)
        await viewer.close()
        expect(app.windows()).toHaveLength(1)
    } finally {
        await app.close()
    }
})

test('on macOS, closing the main window leaves Diagnostics independent', async ({}, testInfo) => {
    test.skip(process.platform !== 'darwin', 'Only macOS keeps the app open with no main window')
    const directory = testInfo.outputPath('profile')
    await mkdir(directory, { recursive: true })
    const app = await launchReleaseMaestro(directory, testInfo)
    try {
        const main = await app.firstWindow()
        await expect(main.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
        const opened = app.waitForEvent('window')
        await main.evaluate(() => window.maestro.openDiagnostics())
        const viewer = await opened
        await expect(viewer.getByRole('heading', { name: 'Diagnostics' })).toBeVisible()
        await main.close()
        await expect(viewer.getByRole('heading', { name: 'Diagnostics' })).toBeVisible()
        const reopened = app.waitForEvent('window')
        await app.evaluate(({ app }) => {
            app.emit('activate')
        })
        const restored = await reopened
        await expect(restored.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
    } finally {
        await app.close()
    }
})

async function verifyPrivateReport(path: string) {
    if (process.platform !== 'win32') {
        expect((await stat(path)).mode & 0o777).toBe(0o600)
        return
    }
    const result = execFileSync(
        'powershell.exe',
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
        $acl=Get-Acl -LiteralPath $env:MAESTRO_TEST_FILE
        $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        $me=[Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $me.Value
    `,
        ],
        { env: { ...process.env, MAESTRO_TEST_FILE: path }, encoding: 'utf8' },
    )
    expect(result.trim()).toBe('True')
}
test('saves exactly the preview from Diagnostics while live collection continues', async ({}, testInfo) => {
    const directory = testInfo.outputPath('profile')
    await mkdir(directory, { recursive: true })
    const path = testInfo.outputPath('incident.jsonl')
    const app = await launchReleaseMaestro(directory, testInfo)
    try {
        const main = await app.firstWindow()
        await expect(main.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
        const opened = app.waitForEvent('window')
        await main.evaluate(() => window.maestro.openDiagnostics())
        const viewer = await opened
        await viewer.getByRole('button', { name: 'Logs', exact: true }).click()
        await viewer.getByRole('searchbox', { name: 'Search logs' }).fill('nonexistent')
        await viewer.getByRole('button', { name: 'Reports' }).press('Enter')
        const prepare = viewer.getByRole('button', { name: 'Preview report' })
        await prepare.press('Enter')
        await expect(viewer.getByRole('heading', { name: 'Report preview' })).toBeFocused()
        const text = viewer.getByRole('textbox', { name: 'File contents' })
        const first = await text.inputValue()
        await expect(text).toHaveAttribute('wrap', 'off')
        await viewer.getByRole('switch', { name: 'Wrap lines' }).press('Space')
        await expect(text).toHaveAttribute('wrap', 'soft')
        await expect(text).toHaveValue(first)
        const manifest = JSON.parse(first.split('\n')[0] ?? '')
        expect(manifest.selection).toEqual({ scope: { type: 'session' }, includeRequests: false })
        expect(first).toContain('"kind":"readme"')
        await main.evaluate(() =>
            window.maestro.logDiagnostic({
                event: 'feed.retry',
                scope: 'feed',
                time: Date.now(),
                level: 'warn',
                fields: { attempt: 42 },
            }),
        )
        await viewer.getByRole('button', { name: 'Next page' }).press('Enter')
        await expect(text).toBeFocused()
        const second = await text.inputValue()
        expect(second).toContain('"event":"app.start"')
        expect(second).not.toContain('"attempt":42')
        await app.evaluate(({ dialog, BrowserWindow }, path) => {
            let calls = 0
            Reflect.set(dialog, 'showSaveDialog', async (parent: Electron.BrowserWindow) => {
                if (!BrowserWindow.getAllWindows().includes(parent) || parent.getTitle() !== 'Diagnostics')
                    throw new Error('Wrong dialog owner')
                return { canceled: ++calls === 1, filePath: path }
            })
        }, path)
        const save = viewer.getByRole('button', { name: 'Save report…' })
        await save.press('Enter')
        await expect(viewer.getByText('Save cancelled.')).toBeVisible()
        await expect(save).toBeFocused()
        await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
        await writeFile(path, 'previous report', { mode: 0o644 })
        await save.press('Enter')
        await expect(viewer.getByText('Report saved locally.')).toBeVisible()
        expect(await readFile(path, 'utf8')).toBe(first + second)
        await verifyPrivateReport(path)
        await viewer.getByRole('button', { name: 'Change selection' }).press('Enter')
        await prepare.press('Enter')
        await viewer.getByRole('button', { name: 'Next page' }).press('Enter')
        await expect(text).toHaveValue(/"attempt":42/)
        await app.evaluate(({ dialog }, path) => {
            Reflect.set(
                dialog,
                'showSaveDialog',
                () =>
                    new Promise(resolve => {
                        Reflect.set(globalThis, 'confirmReport', () =>
                            resolve({ canceled: false, filePath: path }),
                        )
                    }),
            )
        }, path)
        await save.press('Enter')
        await expect(viewer.getByText('Saving report…')).toBeVisible()
        await text.focus()
        await app.evaluate(() => Reflect.get(globalThis, 'confirmReport')())
        await expect(viewer.getByText('Report saved locally.')).toBeVisible()
        await expect(text).toBeFocused()
        await save.press('Enter')
        await expect(viewer.getByText('Saving report…')).toBeVisible()
        await viewer.keyboard.press('ControlOrMeta+f')
        await expect(viewer.getByRole('searchbox', { name: 'Search logs' })).toBeFocused()
        await app.evaluate(() => Reflect.get(globalThis, 'confirmReport')())
        await expect(viewer.getByText('Report saved locally.')).toBeVisible()
        expect(await readFile(path, 'utf8')).toContain('"attempt":42')
        await verifyPrivateReport(path)
        const id = await viewer.evaluate(
            async () =>
                (await window.diagnostics?.prepareReport({ scope: { type: 'all' }, includeRequests: true }))
                    ?.id,
        )
        expect(id).toBeTruthy()
        await viewer.reload()
        await expect(viewer.getByRole('heading', { name: 'Diagnostics' })).toBeVisible()
        expect(await viewer.evaluate(value => window.diagnostics?.saveReport(value), id ?? '')).toBe(
            'unavailable',
        )
    } finally {
        await app.close()
    }
})
