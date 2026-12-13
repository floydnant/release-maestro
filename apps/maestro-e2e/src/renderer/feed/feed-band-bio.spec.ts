// Covers the band bio beside a release: cut to a few lines with "more", and a label column that
// scrolls instead of growing the feed item.
import { expect, type Locator, type Page, test } from '@playwright/test'
import { HydratedFeedItem } from '@release-maestro/core'
import { createHydratedRelease, createRendererScenario, scenarioBuilder } from '../scenario-harness'

const longBio =
    'Shore Lines is a small label for tape loops, field recordings and slow ambient music.<br><br>' +
    'Since 2014, we have released patient, hand-dubbed tapes from coastal towns, recorded in ' +
    'kitchens, boathouses and empty churches.<br><br>' +
    'Every edition is limited, and every sleeve is printed by hand on recycled card.<br><br>' +
    'Letters reach us at <a href="https://shorelines.example/contact" target="_blank" ' +
    'rel="noopener noreferrer">our harbour office</a>.'

const releaseWithBio = (bio: string): HydratedFeedItem => {
    const base = createHydratedRelease()
    if (!base.data.band) throw new Error('The release fixture has no band')
    return createHydratedRelease({
        id: 'release-with-bio',
        data: {
            ...base.data,
            releaseName: 'Tidepool',
            unsubscribeUrl: 'https://shorelines.example/unfollow',
            band: {
                ...base.data.band,
                name: 'Shore Lines',
                bio,
                links: ['Website', 'Instagram', 'SoundCloud'].map(text => ({
                    url: `https://shorelines.example/${text.toLowerCase()}`,
                    text,
                })),
            },
        },
    })
}

/** The same release without band information: no label column to size the feed item. */
const withoutBand = (release: HydratedFeedItem): HydratedFeedItem =>
    createHydratedRelease({
        id: 'release-without-band',
        data: { ...release.data, releaseName: 'Driftwood', band: null },
    })

const openFeed = async (page: Page, releases: HydratedFeedItem[]) => {
    await createRendererScenario(page, scenarioBuilder().feed(releases).build())
    await expect(page.getByRole('link', { name: releases[0]?.data.releaseName })).toBeVisible()
}

const moreButton = (page: Page) => page.getByRole('button', { name: 'Read more about Shore Lines' })
const bioParagraph = (page: Page) => page.getByText(/^Shore Lines is a small label/)
const bioLink = (page: Page) => page.getByRole('link', { name: 'our harbour office' })

/** Polls a laid-out height; `undefined` until the element has a box. */
const height = (locator: Locator) => async () => (await locator.boundingBox())?.height
const feedItem = (page: Page, release: HydratedFeedItem) =>
    page.getByRole('article', { name: release.data.releaseName })
/** How much taller one feed item is than another; `undefined` until both have a box. */
const heightDifference = (page: Page, release: HydratedFeedItem, other: HydratedFeedItem) => async () => {
    const [releaseHeight, otherHeight] = await Promise.all([
        height(feedItem(page, release))(),
        height(feedItem(page, other))(),
    ])
    return releaseHeight === undefined || otherHeight === undefined ? undefined : releaseHeight - otherHeight
}

test.describe('release feed band bio', () => {
    test('cuts a long bio to a few lines and shows the rest on "more"', async ({ page }) => {
        await openFeed(page, [releaseWithBio(longBio)])
        await expect(moreButton(page)).toHaveText('more')
        const cutHeight = await height(bioParagraph(page))()
        expect(cutHeight).toBeGreaterThan(0)

        await expect(bioLink(page)).not.toBeInViewport()

        await moreButton(page).click()

        await expect(moreButton(page)).toHaveCount(0)
        // "more" is gone, so focus continues in the text it revealed.
        await expect(bioParagraph(page)).toBeFocused()
        await expect.poll(height(bioParagraph(page))).toBeGreaterThan(cutHeight ?? Infinity)
        await bioLink(page).scrollIntoViewIfNeeded()
        await expect(bioLink(page)).toBeInViewport()
    })

    test('shows the whole bio when Tab reaches a link the cut hides', async ({ page }) => {
        await openFeed(page, [releaseWithBio(longBio)])
        await page.getByRole('link', { name: 'Following Shore Lines – unfollow' }).press('Tab')

        await expect(bioLink(page)).toBeFocused()
        await expect(moreButton(page)).toHaveCount(0)
        await expect(bioLink(page)).toBeInViewport()
    })

    test('shows a short bio whole, without "more"', async ({ page }) => {
        await openFeed(page, [releaseWithBio('Tapes from the coast.')])

        await expect(page.getByText('Tapes from the coast.')).toBeVisible()
        await expect(moreButton(page)).toHaveCount(0)
    })

    test('scrolls the label column instead of growing the feed item', async ({ page }) => {
        const release = releaseWithBio(longBio)
        const twin = withoutBand(release)
        await openFeed(page, [release, twin])

        await expect.poll(heightDifference(page, release, twin)).toBe(0)

        await moreButton(page).click()
        const lastLabelLink = page.getByRole('link', { name: 'SoundCloud' })
        await expect(lastLabelLink).not.toBeInViewport()

        await lastLabelLink.scrollIntoViewIfNeeded()

        await expect(lastLabelLink).toBeInViewport()
        await expect.poll(heightDifference(page, release, twin)).toBe(0)
    })
})
