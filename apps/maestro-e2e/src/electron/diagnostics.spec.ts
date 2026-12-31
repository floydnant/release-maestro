import { expect, test } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchReleaseMaestro } from './launch-release-maestro'

test('Settings copies the same local folder it opens without putting its path in the log', async ({}, testInfo) => {
    const directory = testInfo.outputPath('private-log-profile')
    await mkdir(directory, { recursive: true })
    const app = await launchReleaseMaestro(directory, testInfo)
    try {
        const page = await app.firstWindow()
        await page.getByRole('button', { name: 'Skip for now' }).click()
        await page.getByRole('link', { name: 'Settings', exact: true }).click()
        const settings = page.getByRole('dialog', { name: 'Settings' })
        // Exercise the real IPC without opening Finder or changing the user's clipboard.
        const calls = await app.evaluateHandle(({ clipboard, shell }) => {
            const paths: string[] = []
            shell.openPath = async path => {
                paths.push(path)
                return ''
            }
            clipboard.writeText = async path => {
                if (!paths.length) throw new Error('Clipboard busy')
                paths.push(path)
            }
            return paths
        })
        const copy = settings.getByRole('button', { name: 'Copy log folder path' })
        await copy.click()
        await expect(settings.getByRole('alert')).toHaveText('Could not copy the path. Try again.')
        await settings.getByRole('button', { name: 'Open log folder' }).click()
        await expect(copy).toBeEnabled()
        await copy.click()
        await expect(settings.getByRole('status')).toHaveText('Path copied.')
        await expect(settings.getByRole('alert')).toHaveCount(0)
        const folder = join(directory, 'log')
        expect(await calls.jsonValue()).toEqual([folder, folder])
    } finally {
        await app.close()
    }
    expect(await readFile(join(directory, 'log', 'main.log'), 'utf8')).not.toContain('private-log-profile')
})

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
