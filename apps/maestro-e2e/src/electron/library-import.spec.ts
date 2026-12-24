import { expect, test } from '@playwright/test'
import { ElectronApplication, Page } from 'playwright'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildTaggedLibrary, cleanupTaggedLibraries } from '../fixtures/tagged-library.fixture'
import { coverArtSvg } from '../fixtures/cover-art.fixture'
import { launchReleaseMaestro } from './launch-release-maestro'

/** Replace the native folder picker with a stub returning the given directory. */
const stubFolderPicker = (app: ElectronApplication, directory: string): Promise<void> =>
    app.evaluate(({ dialog }, dir) => {
        dialog.showOpenDialog = (async () => ({
            canceled: false,
            filePaths: [dir],
            bookmarks: [],
        })) as typeof dialog.showOpenDialog
    }, directory)

let electronApp: ElectronApplication | undefined
let page: Page

test.afterEach(async ({}, testInfo) => {
    try {
        await electronApp?.close()
    } finally {
        electronApp = undefined
        await cleanupTaggedLibraries(testInfo)
    }
})

test('first run gates into onboarding, imports a library, and shows the cover mosaic', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })
    const libraryDir = await buildTaggedLibrary(testInfo)

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()

    const desktopAccess = await page.evaluate(() => {
        const desktop: unknown = Reflect.get(window, 'maestro')
        const hasDesktop = typeof desktop === 'object' && desktop !== null
        return {
            settings: hasDesktop ? typeof Reflect.get(desktop, 'getSettings') : 'undefined',
            debug: hasDesktop ? typeof Reflect.get(desktop, 'debug') : 'undefined',
            node: typeof Reflect.get(window, 'require'),
        }
    })
    expect(desktopAccess).toEqual({
        settings: 'function',
        debug: process.env['MAESTRO_E2E_PACKAGED'] === '1' ? 'undefined' : 'object',
        node: 'undefined',
    })

    // With no configured folders, the guard routes straight into onboarding.
    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
    await expect(page).toHaveURL(/\/import$/)
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled()

    await stubFolderPicker(electronApp, libraryDir)
    await page.getByRole('button', { name: 'Add folders' }).click()
    await expect(page.getByText(libraryDir)).toBeVisible()
    await page.getByRole('button', { name: 'Continue' }).click()

    // Scan finishes into the done step: the live stat tiles settle at their final
    // values (the "Imported" ticker lands on 6) and the mosaic is populated.
    await expect(page.getByRole('heading', { name: 'Your library is ready' })).toBeVisible()
    await expect(page.getByLabel('Imported tracks')).toHaveText('6')
    // 4 albums but only 3 distinct artworks (two share identical cover bytes) —
    // the content-addressed dedupe must collapse them to exactly 3 tiles.
    await expect
        .poll(async () => page.getByTestId('import-mosaic').locator('img').count(), { timeout: 10_000 })
        .toBe(3)
    await page.getByRole('button', { name: 'Take me to my library' }).click()
    await expect(page).toHaveURL(/\/home$/)

    // Settings → Library reflects the persisted folder and the session's terminal result.
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.getByRole('link', { name: 'Library folders', exact: true }).click()
    await expect(page.getByText(libraryDir)).toBeVisible()
    await expect(page.getByLabel('Latest scan result')).toContainText('Completed')
    await expect(page.getByLabel('Latest scan result')).toContainText('6 imported')
    await expect(page.getByText(/Last completed scan: .*6 tracks/)).toBeVisible()

    // Relaunch: guard passes, startup rescan self-heals (all unchanged).
    await electronApp.close()
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()
    await expect(page).toHaveURL(/\/home$/)
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.getByRole('link', { name: 'Library folders', exact: true }).click()
    // The startup rescan produces a fresh terminal result (nothing new to import),
    // while the persisted aggregate still reports the library size.
    await expect(page.getByLabel('Latest scan result')).toContainText('Completed', { timeout: 20_000 })
    await expect(page.getByLabel('Latest scan result')).toContainText('0 imported')
    await expect(page.getByText(/Last completed scan: .*6 tracks/)).toBeVisible({ timeout: 20_000 })

    // Clearing derived artwork must not require changes to the audio files.
    const cacheDir = join(appDataDir, 'cache', 'cover-art')
    const coverNames = (await readdir(cacheDir)).sort()
    expect(coverNames).toHaveLength(3)
    const originalCovers = await Promise.all(coverNames.map(name => readFile(join(cacheDir, name))))
    await electronApp.close()
    await rm(cacheDir, { recursive: true })

    // A blocked cache must report failures and keep artwork eligible for retry.
    await writeFile(cacheDir, 'blocked')
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()
    await expect(page).toHaveURL(/\/home$/)
    await page.getByRole('link', { name: 'Settings' }).click()
    await page.getByRole('link', { name: 'Library folders', exact: true }).click()
    await expect(page.getByLabel('Latest scan result')).toContainText('Completed', { timeout: 20_000 })
    await expect(page.getByLabel('Latest scan result')).toContainText('3 artwork cache failures')
    await expect(page.getByLabel('Latest scan result')).toContainText('6 imported')
    await expect(page.getByLabel('Latest scan result')).not.toContainText('6 failed')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden()
    await page.getByRole('link', { name: 'Albums', exact: true }).click()
    const albums = page.getByRole('grid', { name: 'Albums' })
    const covers = albums.locator('img')
    await expect(albums.getByRole('gridcell')).toHaveCount(4)
    // No sibling artwork exists, so failed cache writes leave album placeholders.
    await expect(covers).toHaveCount(0)
    await rm(cacheDir)
    // Keep the grid mounted while the normal scan pipeline repairs the cache.
    await page.evaluate(() => window.maestro.startScan({ trigger: 'manual' }))
    await expect.poll(async () => (await readdir(cacheDir).catch(() => [])).sort()).toEqual(coverNames)
    expect(await Promise.all(coverNames.map(name => readFile(join(cacheDir, name))))).toEqual(originalCovers)
    await expect(covers).toHaveCount(4)
    await expect
        .poll(() =>
            covers.evaluateAll(images =>
                images.every(image => image instanceof HTMLImageElement && image.naturalWidth > 0),
            ),
        )
        .toBe(true)
})

test('shows folder artwork for a track without embedded art', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })
    const libraryDir = await buildTaggedLibrary(testInfo, [
        {
            fileName: 'track.mp3',
            title: 'Folder artwork',
            artist: 'Test artist',
            album: 'Test album',
        },
    ])
    const artworkPath = join(libraryDir, 'Cover #1.svg')
    await writeFile(artworkPath, coverArtSvg('folder-artwork'))

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()
    await stubFolderPicker(electronApp, libraryDir)
    await page.getByRole('button', { name: 'Add folders' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'Your library is ready' })).toBeVisible()

    const cover = page.getByTestId('import-mosaic').locator('img')
    await expect(cover).toHaveAttribute('src', /^release-maestro:\/\/cover-art\//)
    await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(300)

    // The same image must be inaccessible by direct file URL.
    const directLoad = await page.evaluate(async url => {
        const image = new Image()
        image.src = url
        return image.decode().then(
            () => true,
            () => false,
        )
    }, pathToFileURL(artworkPath).href)
    expect(directLoad).toBe(false)
})

test('failed files surface in Library Settings, linked from onboarding', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })
    const libraryDir = await buildTaggedLibrary(testInfo)
    // A garbage "audio" file: discovered by extension, fails the metadata read.
    await writeFile(join(libraryDir, 'zz-broken.mp3'), 'this is not audio')

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()

    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
    await stubFolderPicker(electronApp, libraryDir)
    await page.getByRole('button', { name: 'Add folders' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()

    // The completion stat tiles count the import and the failure, and link to details.
    await expect(page.getByRole('heading', { name: 'Your library is ready' })).toBeVisible()
    await expect(page.getByLabel('Imported tracks')).toHaveText('6')
    await expect(page.getByLabel('Failed files count')).toHaveText('1')
    await page.getByRole('link', { name: 'View failed files' }).click()

    await expect(page).toHaveURL(/\(modal:settings\/library-folders\)$/)
    await expect(page.getByRole('heading', { name: 'Failed files' })).toBeVisible()
    const failedList = page.getByRole('dialog', { name: 'Settings' }).getByLabel('Failed files')
    await expect(failedList).toContainText('zz-broken.mp3')
    await expect(page.getByText('could not be imported.')).toBeVisible()
    await expect(page.getByLabel('Latest scan result')).toContainText('1 failed')
})

test('onboarding can be skipped and keeps nudging via the sidebar CTA', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()

    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
    await page.getByRole('button', { name: 'Skip for now' }).click()

    await expect(page).toHaveURL(/\/home$/)
    await expect(page.getByText("Your music library isn't set up yet.")).toBeVisible()

    // The CTA re-summons onboarding.
    await page.getByRole('link', { name: 'Set up library' }).click()
    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()

    // Skip persists across relaunches: no gate, CTA still nudges.
    await electronApp.close()
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()
    await expect(page).toHaveURL(/\/home$/)
    await expect(page.getByText("Your music library isn't set up yet.")).toBeVisible()
})

test('library routes are available after onboarding is skipped', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })

    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()

    await page.getByRole('button', { name: 'Skip for now' }).click()

    await page.getByRole('link', { name: 'Tracks' }).click()
    await expect(page).toHaveURL(/\/tracks$/)
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Tracks' })).toBeVisible()

    await page.getByRole('link', { name: 'Library settings' }).click()
    await expect(page).toHaveURL(/\(modal:settings\/library-folders\)$/)
    await expect(page.getByRole('heading', { name: 'Library folders' })).toBeVisible()
    await page.keyboard.press('Escape')

    await page.getByRole('link', { name: 'Set up library' }).click()
    await expect(page).toHaveURL(/\/import$/)
    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
})
