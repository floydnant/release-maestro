import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { ElectronApplication } from 'playwright'
import { installAudioFixtureRoute } from '../fixtures/audio.fixture'
import { launchReleaseMaestro } from './launch-release-maestro'

let electronApp: ElectronApplication | undefined

test.afterEach(async () => {
    await electronApp?.close()
    electronApp = undefined
})

test('the desktop policy permits playback and seeking on the Bandcamp CDN', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    const page = await electronApp.firstWindow()
    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()

    const preview = 'https://t4.bcbits.com/maestro-preview-fixture.mp3'
    await installAudioFixtureRoute(page, preview)
    await page.context().setOffline(true)
    const position = await page.evaluate(async url => {
        const audio = new Audio(url)
        audio.volume = 0
        try {
            await audio.play()
            const seeked = new Promise(resolve => audio.addEventListener('seeked', resolve, { once: true }))
            audio.currentTime = audio.duration * 0.75
            await seeked
            return audio.currentTime / audio.duration
        } finally {
            audio.pause()
        }
    }, preview)
    expect(position).toBeGreaterThanOrEqual(0.75)
})

test('feed filter settings persist across app restarts', async ({}, testInfo) => {
    const appDataDir = testInfo.outputPath('app-data')
    await mkdir(appDataDir, { recursive: true })
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    let page = await electronApp.firstWindow()
    await expect(page.getByRole('heading', { name: 'Set up your music library' })).toBeVisible()
    await page.getByRole('button', { name: 'Skip for now' }).click()
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    let dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('link', { name: 'Feed', exact: true }).click()
    let filterSwitch = dialog.getByRole('switch', { name: 'Hide releases with no playable tracks' })
    await expect(filterSwitch).toBeChecked()
    await filterSwitch.press('Space')
    await expect(filterSwitch).not.toBeChecked()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeHidden()

    await electronApp.close()
    electronApp = await launchReleaseMaestro(appDataDir, testInfo)
    page = await electronApp.firstWindow()
    await expect(page).toHaveURL(/\/home$/)
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('link', { name: 'Feed', exact: true }).click()
    filterSwitch = dialog.getByRole('switch', { name: 'Hide releases with no playable tracks' })
    await expect(filterSwitch).not.toBeChecked()
})
