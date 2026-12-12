import { expect, test } from '@playwright/test'
import { ElectronApplication } from 'playwright'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchReleaseMaestro } from './launch-release-maestro'

// Windows exposes the read-only attribute, not POSIX group and other permission bits.
const permissionMask = process.platform === 'win32' ? 0o600 : 0o777

let electronApp: ElectronApplication | undefined

test.afterEach(async () => {
    await electronApp?.close()
    electronApp = undefined
})

test('keeps renderer and worker events in a local log and exports them', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    const exportPath = testInfo.outputPath('diagnostics.jsonl')
    const logPath = join(appDataDir, 'log', 'main.log')
    await mkdir(appDataDir, { recursive: true })

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    const page = await electronApp.firstWindow()
    await page.getByRole('button', { name: 'Skip for now' }).click()
    const settings = page.getByRole('link', { name: 'Settings', exact: true })
    await settings.click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const diagnostics = dialog.getByRole('link', { name: 'Diagnostics' })
    await diagnostics.press('Enter')
    await expect(diagnostics).toHaveAttribute('aria-current', 'page')
    await expect(dialog.getByRole('heading', { name: 'Diagnostics' })).toBeVisible()
    const preview = dialog.getByRole('table', { name: 'Recent events' })
    await expect(preview).toContainText('renderer.ready')

    const consoleMessages: string[] = []
    page.on('console', message => consoleMessages.push(message.text()))
    const refresh = dialog.getByRole('button', { name: 'Refresh preview' })
    await refresh.press('Enter')
    await expect(preview).toContainText('diagnostics.preview.refreshed')
    await expect(refresh).toBeFocused()
    await expect
        .poll(() =>
            consoleMessages.some(message => message.includes('[diagnostics] diagnostics.preview.refreshed')),
        )
        .toBe(true)

    const appVersion = await page.evaluate(async () => {
        const electron = window.require('electron') as typeof import('electron')
        await electron.ipcRenderer.invoke('metadata:ping')
        return electron.ipcRenderer.invoke('get-app-version')
    })

    await electronApp.evaluate(() => {
        setImmediate(() => {
            void Promise.reject(
                new Error('diagnostics test rejection at /Users/alice/Private Music/file.flac'),
            )
        })
    })

    await expect
        .poll(async () => {
            const content = await readFile(logPath, 'utf8').catch(() => '')
            return content
                .split('\n')
                .slice(0, -1)
                .filter(Boolean)
                .map(line => JSON.parse(line) as { source: string; event: string })
        })
        .toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    source: 'main',
                    event: 'app.start',
                    fields: expect.objectContaining({ version: appVersion }),
                }),
                expect.objectContaining({ source: 'renderer', event: 'diagnostics.preview.refreshed' }),
                expect.objectContaining({ source: 'worker', event: 'engine.started' }),
                expect.objectContaining({ source: 'main', event: 'process.unhandled-rejection' }),
            ]),
        )

    await refresh.press('Enter')
    const problems = dialog.getByRole('switch', { name: 'Warnings and errors only' })
    await problems.press('Space')
    await expect(problems).toBeChecked()
    await expect(preview).not.toContainText('renderer.ready')

    const search = dialog.getByRole('searchbox', { name: 'Search events' })
    await search.fill('Private Music')
    await expect(preview).toContainText('No matching events')
    await search.fill('DIAGNOSTICS TEST REJECTION')
    const rejection = preview.getByRole('button', { name: 'Details for process.unhandled-rejection' })
    await rejection.press('Enter')
    await expect(rejection).toHaveAttribute('aria-expanded', 'true')
    await expect(preview).toContainText('diagnostics test rejection at [path]')
    await expect(preview.getByRole('button', { name: 'Copy event' })).toBeVisible()
    await rejection.press('Space')
    await expect(rejection).toHaveAttribute('aria-expanded', 'false')
    await dialog.getByRole('button', { name: 'Clear search' }).click()
    await expect(search).toBeFocused()

    await electronApp.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = (async () => ({
            canceled: false,
            filePath: path,
        })) as typeof dialog.showSaveDialog
    }, exportPath)
    await writeFile(exportPath, 'old export')
    await chmod(exportPath, 0o644)
    const exportButton = dialog.getByRole('button', { name: 'Export diagnostics' })
    await exportButton.press('Enter')
    await expect(page.getByRole('status', { name: 'Diagnostics export' })).toContainText(
        'Saved diagnostics to',
    )

    await expect(exportButton).toBeFocused()
    const exported = (await readFile(exportPath, 'utf8')).trim().split('\n')
    expect((await stat(exportPath)).mode & permissionMask).toBe(0o600)
    expect(exported.map(line => JSON.parse(line) as { event: string })).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ event: 'diagnostics.exported', appVersion }),
            expect.objectContaining({ event: 'renderer.ready' }),
            expect.objectContaining({ event: 'process.unhandled-rejection' }),
        ]),
    )
    expect(exported.join('\n')).not.toContain('Private Music')
    await exportButton.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(settings).toBeFocused()
})
