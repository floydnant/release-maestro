import { requestContext, type ImportMeasurements } from '../bandcamp/import-measurements'
import type { BandcampRequestJournal } from '../bandcamp/bandcamp-request-journal'
import { createMainLogger, releaseUrlId } from '../../logging/logger'
import { randomUUID } from 'node:crypto'
import {
    EmailImportProgress,
    FeedItemView,
    FeedItemWithPurchases,
    FetchFailedException,
    HydratedBandcampReleaseFeedItem,
    HydratedFeedItem,
    assertUnreachable,
    mapBandcampReleaseFeedItemToHydratedFeedItem,
    resolveFeedSettings,
} from '@release-maestro/core'
import { Observable } from 'rxjs'
import { BandcampApiBackendService } from '../bandcamp/bandcamp-api.backend.service'
import {
    BandcampApiException,
    BandcampApiRateLimitedException,
    BandcampApiFailedToFetchTralbumException,
    BandcampApiMalformedTralbumDataException,
    lookupFailure,
} from '../bandcamp/bandcamp-api.exceptions'
import { EmailBackendRepository } from '../email/email.backend.repository'
import { SettingsBackendService } from '../settings.backend.service'
import { EmailImportPass } from './email-import-pass'
import { FeedBackendRepository } from './feed.backend.repository'

const log = createMainLogger('feed')
const UNPLAYABLE_RELEASE_RECHECK_MS = 1000 * 60 * 5
const MAX_UNPLAYABLE_RELEASE_CHECKS = 1000

/** A release page that could not be loaded becomes the release's error card. Cancellation is rethrown. */
const toHydrationError = (
    tralbumUrl: string,
    error: unknown,
): BandcampApiException | FetchFailedException => {
    if (error instanceof BandcampApiException || error instanceof FetchFailedException) {
        return error
    }
    if (error instanceof Error && error.name !== 'AbortError')
        return new BandcampApiMalformedTralbumDataException(tralbumUrl, error)
    throw error
}

export class FeedBackendService {
    private readonly unplayableReleaseChecks = new Map<string, number>()
    constructor(
        private emailRepo: EmailBackendRepository,
        private bandcampApiService: BandcampApiBackendService,
        private feedBackendRepository: FeedBackendRepository,
        private settingsService: SettingsBackendService,
        private journal?: BandcampRequestJournal,
    ) {}

    /** Starts one import pass; see {@link EmailImportPass} for its progress and terminal updates. */
    async triggerEmailImport(
        abortSignal: AbortSignal,
        importId: string = randomUUID(),
        measurement?: ImportMeasurements,
    ): Promise<Observable<EmailImportProgress>> {
        return new EmailImportPass(
            this.emailRepo,
            this.feedBackendRepository,
            this.bandcampApiService,
            abortSignal,
            importId,
            measurement,
        ).start()
    }

    // @TODO: error handling
    async hydrateBandcampFeedItem(
        item: FeedItemWithPurchases,
        action: 'load' | 'retry' = 'load',
    ): Promise<HydratedBandcampReleaseFeedItem> {
        const { tralbumUrl } = item.data
        if (!tralbumUrl) {
            log.warn('feed.release.missing-url', { itemId: item.id })
            return mapBandcampReleaseFeedItemToHydratedFeedItem(item, null, null)
        }
        const itemId = this.feedBackendRepository.currentItemId(item.id)
        const complete = this.journal?.hydrating(itemId, tralbumUrl)
        const tralbum = await requestContext
            .run({ itemId, retry: action === 'retry' ? 1 : 0 }, async () =>
                this.bandcampApiService.scrapeTralbumInfo(tralbumUrl),
            )
            .catch((error: unknown) => toHydrationError(tralbumUrl, error))
            .catch((error: unknown) => {
                complete?.(undefined)
                throw error
            })
        complete?.(
            tralbum instanceof BandcampApiRateLimitedException
                ? 'rate limited'
                : tralbum instanceof Error
                  ? 'failed'
                  : 'loaded',
        )
        if (tralbum instanceof Error) {
            const fields = {
                itemId,
                ...lookupFailure(tralbum),
                urlId: releaseUrlId(tralbumUrl) ?? null,
            }
            if (tralbum instanceof BandcampApiFailedToFetchTralbumException)
                log.errorEvent('feed.hydration.failed', fields)
            else log.error('feed.hydration.failed', tralbum, fields)
        }
        return tralbum instanceof Error
            ? mapBandcampReleaseFeedItemToHydratedFeedItem(item, null, tralbum)
            : mapBandcampReleaseFeedItemToHydratedFeedItem(item, tralbum, null)
    }

    async hydrateFeed(
        items: FeedItemWithPurchases[],
        hideUnplayableReleases = resolveFeedSettings(this.settingsService.getSettings().feed)
            .hideUnplayableReleases,
        action: 'load' | 'retry' = 'load',
    ): Promise<HydratedFeedItem[]> {
        const start = Date.now()
        const promises = items.map(async item => {
            const checkedAt = this.unplayableReleaseChecks.get(item.data.tralbumUrl)
            if (
                hideUnplayableReleases &&
                checkedAt !== undefined &&
                Date.now() - checkedAt < UNPLAYABLE_RELEASE_RECHECK_MS
            )
                return null

            if (item.type == 'BANDCAMP.TRALBUM') {
                const hydrated = await this.hydrateBandcampFeedItem(item, action)
                this.unplayableReleaseChecks.delete(item.data.tralbumUrl)
                if (!hydrated.error && !hydrated.data.tracks.some(track => !!track.streamUrl)) {
                    this.unplayableReleaseChecks.set(item.data.tralbumUrl, Date.now())
                    if (this.unplayableReleaseChecks.size > MAX_UNPLAYABLE_RELEASE_CHECKS) {
                        const oldestUrl = this.unplayableReleaseChecks.keys().next().value
                        if (oldestUrl !== undefined) this.unplayableReleaseChecks.delete(oldestUrl)
                    }
                }
                return hydrated
            }

            return assertUnreachable(item.type as never, 'Unhandled feed item type:')
        })
        const hydratedFeedItems = await Promise.all(promises)
        log.info('feed.hydration.finished', {
            durationMs: Date.now() - start,
            count: hydratedFeedItems.length,
            skipped: hydratedFeedItems.filter(item => !item).length,
        })

        return hydratedFeedItems.filter(
            (item): item is HydratedFeedItem =>
                item !== null &&
                (!hideUnplayableReleases ||
                    item.error !== null ||
                    item.data.tracks.some(track => !!track.streamUrl)),
        )
    }

    async loadFeed(index: number, count: number, excludedIds: string[] = []): Promise<HydratedFeedItem[]> {
        const release = this.bandcampApiService.holdFeedPriority()
        try {
            const { hideUnplayableReleases, snoozeHours } = resolveFeedSettings(
                this.settingsService.getSettings().feed,
            )
            const items: HydratedFeedItem[] = []
            const scannedIds = [...excludedIds]
            // Hidden releases remain unviewed. Continue past them to fill the visible page.
            while (items.length < count) {
                const remaining = count - items.length
                const candidates = await this.feedBackendRepository.listFeedItems({
                    index,
                    count: remaining,
                    excludedIds: scannedIds,
                    snoozeHours,
                })
                if (candidates.length === 0) break
                items.push(...(await this.hydrateFeed(candidates, hideUnplayableReleases)))
                scannedIds.push(...candidates.map(item => item.id))
                if (candidates.length < remaining) break
            }
            return items
        } finally {
            release()
        }
    }

    async hasFeed(): Promise<boolean> {
        return await this.feedBackendRepository.hasFeedItems()
    }

    async reloadFeedItems(ids: string[]): Promise<HydratedFeedItem[]> {
        const release = this.bandcampApiService.holdFeedPriority()
        try {
            log.info('feed.hydration.retry', { count: ids.length })
            const items = await this.feedBackendRepository.getFeedItems(ids)
            // Retry the requested entries even if they are now viewed or previously looked unplayable.
            return await this.hydrateFeed(items, false, 'retry')
        } finally {
            release()
        }
    }

    async markFeedItemAsViewed(view: FeedItemView) {
        await this.feedBackendRepository.markFeedItemViewed(view)
    }
}
