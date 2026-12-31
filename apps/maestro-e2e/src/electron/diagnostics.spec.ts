import { expect, test } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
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
        const open = settings.getByRole('button', { name: 'Open log folder' })
        const row = settings.getByRole('list', { name: 'Support' })
        const before = await row.boundingBox()
        const icon = copy.locator('svg')
        await expect(icon).toBeVisible()
        const original = await icon.innerHTML()
        const openBox = await open.evaluate(button => button.getBoundingClientRect().toJSON())
        const copyBox = await copy.evaluate(button => button.getBoundingClientRect().toJSON())
        expect(copyBox.top).toBeGreaterThanOrEqual(openBox.top)
        expect(copyBox.bottom).toBeLessThanOrEqual(openBox.bottom)
        await copy.click()
        await expect(settings.getByRole('alert')).toHaveText('Could not copy the path. Try again.')
        await open.click()
        await expect(copy).toBeEnabled()
        await copy.click()
        await expect(settings.getByRole('status')).toHaveText('Path copied.')
        await expect(settings.getByRole('alert')).toHaveCount(0)
        await expect.poll(() => icon.innerHTML()).not.toBe(original)
        expect(await row.boundingBox()).toEqual(before)
        await expect(settings.getByRole('status')).toBeEmpty()
        await expect.poll(() => icon.innerHTML()).toBe(original)
        const folder = join(directory, 'log')
        expect(await calls.jsonValue()).toEqual([folder, folder])
    } finally {
        await app.close()
    }
    expect(await readFile(join(directory, 'log', 'main.log'), 'utf8')).not.toContain('private-log-profile')
})

test('a failed upgrade keeps the SQLite explanation and frames without writing migration SQL', async ({}, testInfo) => {
    const directory = testInfo.outputPath('private-upgrade-profile')
    await mkdir(join(directory, 'data'), { recursive: true })
    const database = new DatabaseSync(join(directory, 'data', 'mailbox-tool.db'))
    try {
        database.exec('CREATE TABLE songs (id TEXT)')
    } finally {
        database.close()
    }
    const app = await launchReleaseMaestro(directory, testInfo)
    try {
        await app.firstWindow()
    } finally {
        await app.close()
    }
    const log = await readFile(join(directory, 'log', 'main.log'), 'utf8')
    const failed = log
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
        .find(record => record.event === 'database.migrations.failed')
    expect(failed?.fields).toMatchObject({
        appCode: 'DATABASE_MIGRATION_FAILED',
        causeCode: 'SQLITE_ERROR',
        causeMessage: 'table songs already exists',
        errorStack: expect.any(String),
        causeStack: expect.any(String),
    })
    expect(log).not.toMatch(/CREATE TABLE|private-upgrade-profile|statement-breakpoint/)
})

test('keeps named diagnostics private and flushes through app shutdown', async ({}, testInfo) => {
    const directory = testInfo.outputPath('profile')
    await mkdir(directory, { recursive: true })
    const app = await launchReleaseMaestro(directory, testInfo)
    const terminal: string[] = []
    app.process().stderr?.on('data', chunk => terminal.push(String(chunk)))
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
                    errorMessage: 'Never persist private mail',
                    errorStack: 'at private.invalid:4:2',
                },
            })
            for (let i = 0; i < 3; i++) console.warn('NG0913: Never persist private mail')
            console.warn('[feed] feed.retry')
            // Exercise the real renderer logger and Chromium's native policy message.
            const error = new Error('Value must be 0 or greater and less or equal to max')
            error.stack = error.message + '\n    at renderProgress (file:///private/terminal-only.js:42:11)'
            window.dispatchEvent(new ErrorEvent('error', { error }))
            const blocked = new Promise<void>(resolve => {
                document.addEventListener('securitypolicyviolation', event => {
                    if (event.effectiveDirective === 'worker-src') resolve()
                })
            })
            const url = URL.createObjectURL(new Blob(['void 0']))
            try {
                new Worker(url).terminate()
            } catch {
                // Some Chromium versions reject construction synchronously.
            } finally {
                URL.revokeObjectURL(url)
            }
            await blocked
        }, sourceTime)
        await expect(
            page.evaluate(() => Reflect.apply(window.maestro.logDiagnostic, null, [{ event: 'app.start' }])),
        ).rejects.toThrow()
    } finally {
        await app.close()
    }
    const log = await readFile(join(directory, 'log', 'main.log'), 'utf8')
    expect(log).not.toMatch(/Never persist|private.invalid|secret|diagnostics.lost/)
    const stderr = terminal.join('')
    expect(stderr).toContain('[bootstrap] renderer.exception')
    expect(stderr).toContain('[renderer:bootstrap] renderer.exception')
    expect(stderr).toContain('errorStack')
    expect(stderr).toContain('at renderProgress (file:///private/terminal-only.js:42:11)')
    expect(log).not.toContain('terminal-only')
    expect(stderr).toContain('Value must be 0 or greater and less or equal to max')
    expect(stderr).toContain('NG0913: Never persist private mail')
    expect(log).not.toContain('blob:')
    const events = log
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    expect(events).toContainEqual(expect.objectContaining({ event: 'app.cleanup.completed' }))
    expect(events).toContainEqual(
        expect.objectContaining({
            event: 'ipc.request.failed',
            fields: expect.objectContaining({
                channel: 'diagnostics:log',
                errorMessage: 'Invalid IPC payload for diagnostics:log',
            }),
        }),
    )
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
    const errors = events.filter(event => event.event === 'renderer.exception')
    expect(errors).toHaveLength(1)
    expect(errors[0].fields.errorMessage).toBe('Value must be 0 or greater and less or equal to max')
    expect(
        events.filter(event => event.fields.errorMessage === 'Content Security Policy blocked a blob worker'),
    ).toHaveLength(1)
    expect(
        events
            .filter(event => event.event === 'renderer.console' && event.fields.category === 'angular')
            .map(event => event.fields.repeated),
    ).toEqual([0, 2])
    expect(await readFile(join(directory, 'log', 'README.md'), 'utf8')).toContain('sessionId')
})
