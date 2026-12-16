import z from 'zod'
import { CalendarDay } from './calendar-day.schema'
import {
    bandcampEmailFansBoughtMusicFeedSourceItemSchema,
    bandcampEmailNewReleaseFeedSourceItemSchema,
    BandcampFan,
    BandcampPurchase,
} from './feed-source.schema'
import { BandData, ScrapedTralbumInfo } from './bandcamp-api.schema'

// Main hydrates the releases in each page concurrently.
export const MAX_FEED_PAGE_SIZE = 10

/** Most releases one reload request may ask for. */
export const MAX_RELOAD_FEED_ITEMS = 20
export const reloadFeedItemsRequestSchema = z.object({
    ids: z.array(z.string().min(1).max(200)).min(1).max(MAX_RELOAD_FEED_ITEMS),
})
export type ReloadFeedItemsRequest = z.infer<typeof reloadFeedItemsRequestSchema>

// A view belongs to the notification displayed in the window, even if a later import reused its ID.
export const feedItemViewSchema = z.object({
    id: z.string(),
    emailId: z.string(),
    isSnoozed: z.boolean(),
})
export type FeedItemView = z.infer<typeof feedItemViewSchema>

const feedItemBaseSchema = z.object({
    id: z.string(),
    /**
     * Datetime the item was ingested into the feed database.
     */
    ingestedAt: z.date(),
    /**
     * Indicates the time of event the source of the feed item was originally generated at.
     * E.g.
     * - for emails: the datetime the email was received at
     * - for links: the datetime the link was pasted into the stash
     * - for rss feeds: the datetime the item was published at
     */
    eventDate: z.date(),
    isSnoozed: z.boolean(),
    lastViewedAt: z.date().nullable(),
    dedupeIdentifier: z.string(),
})

export const bandcampTralbumFeedItem = feedItemBaseSchema.extend({
    type: z.literal('BANDCAMP.TRALBUM'),
    data: z.object({
        tralbumUrl: z.string(),
        tralbumType: z.enum(['album', 'track']),
    }),
    source: z.discriminatedUnion('type', [
        bandcampEmailNewReleaseFeedSourceItemSchema,
        bandcampEmailFansBoughtMusicFeedSourceItemSchema.pick({
            type: true,
            messageId: true,
            dateReceived: true,
            isRead: true,
        }),
    ]),
})
export type BandcampFeedItem = z.infer<typeof bandcampTralbumFeedItem>

export const feedItemMasterSchema = z.discriminatedUnion('type', [bandcampTralbumFeedItem])
export type FeedItemMaster = z.infer<typeof feedItemMasterSchema>

/**
 * A feed item with the purchases that name its release URLs. Purchases and their fans live in their
 * own tables, not in the item's `data`; the feed repository joins them on read and splits them on write.
 */
export type FeedItemWithPurchases = FeedItemMaster & { purchases: BandcampPurchase[] }

////////////////////////////////////////////////////////////////////////////////
/////////////////////////////////// HYDRATED ///////////////////////////////////
////////////////////////////////////////////////////////////////////////////////

export type HydratedBandcampReleaseFeedItem = {
    data: {
        releaseUrl: string
        releaseDate: CalendarDay | null
        emailReceivedAt: Date
        isEmailRead: boolean
        emailId: string
        fans: BandcampFan[]
        releaseName: string
        band: BandData | null
        artist: string | null
        releaseType: 'album' | 'track'
        about: string
        /** The renderer loads each link's title and favicon as a preview. */
        links: string[]
        unsubscribeUrl: string | null
        unsubscribeText: string
        imageUrl: string | undefined
        iframeUrl: string | null
        tracks: (ScrapedTralbumInfo['tracks'][number] & { fans: BandcampFan[] })[]
        /** The track an announcement of a single named, which plays first. */
        announcedTrackIndex: number | null
    }
    /** `isPermanent`: Bandcamp refused the release, so loading it again will not help. */
    error: { message: string; retryAt?: number; isPermanent?: boolean } | null
    id: string
    type: 'BANDCAMP.TRALBUM'
    sourceType: BandcampFeedItem['source']['type']
}

export type HydratedFeedItem = HydratedBandcampReleaseFeedItem
