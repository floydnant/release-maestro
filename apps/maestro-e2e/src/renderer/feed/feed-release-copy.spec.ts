// Covers the markup scraped from Bandcamp, the release's about text and the band bio: links render,
// and Angular's sanitizer removes anything that could run script in the app.
import { expect, test } from '@playwright/test'
import { createHydratedRelease, createRendererScenario, scenarioBuilder } from '../scenario-harness'

const hostileImage = (alt: string) =>
    `<img src="invalid:" alt="${alt}" onerror="window.scrapedScriptRan = true">`

test('renders scraped links and drops event handlers', async ({ page }) => {
    const base = createHydratedRelease()
    if (!base.data.band) throw new Error('The release fixture has no band')
    const release = createHydratedRelease({
        data: {
            ...base.data,
            about:
                'Mastered at <a href="https://studio.example/" target="_blank" rel="noopener noreferrer">the studio</a>.' +
                `<br>${hostileImage('About image')}`,
            band: {
                ...base.data.band,
                bio:
                    'Letters reach us at <a href="https://label.example/" target="_blank" rel="noopener noreferrer">the office</a>.' +
                    hostileImage('Bio image'),
            },
        },
    })
    await createRendererScenario(page, scenarioBuilder().feed([release]).build())

    const links = [
        { name: 'the studio', href: 'https://studio.example/' },
        { name: 'the office', href: 'https://label.example/' },
    ]
    for (const { name, href } of links) {
        const link = page.getByRole('link', { name })
        await expect(link).toHaveAttribute('href', href)
        await expect(link).toHaveAttribute('target', '_blank')
    }
    for (const name of ['About image', 'Bio image']) {
        await expect(page.getByRole('img', { name })).not.toHaveAttribute('onerror')
    }
    expect(await page.evaluate(() => 'scrapedScriptRan' in window)).toBe(false)
})
