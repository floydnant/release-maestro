import z from 'zod'
import { emailSchema } from './email.schema'

export const bandcampFanSchema = z.object({
    name: z.string(),
    profileUrl: z.string(),
    imageUrl: z.string().nullable(),
})
export type BandcampFan = z.infer<typeof bandcampFanSchema>

/** A bought album or track and the fans who bought it, as one notification reports them. */
export const bandcampPurchaseSchema = z.object({
    tralbumUrl: z.string(),
    /** The title the notification gives the album or track, when it names one. */
    title: z.string().nullable(),
    fans: bandcampFanSchema.array(),
})
export type BandcampPurchase = z.infer<typeof bandcampPurchaseSchema>

export const bandcampEmailNewReleaseFeedSourceItemSchema = emailSchema.extend({
    type: z.literal('EMAIL.BANDCAMP_NEW_RELEASE'),
    releaseUrl: z.string(),
    /** The email's original address when the release redirected to a Bandcamp URL. */
    originalReleaseUrl: z.string().optional(),
    releaseType: z.enum(['album', 'track']),
    links: z.string().array(),
})
export type BandcampEmailNewReleaseFeedSourceItem = z.infer<
    typeof bandcampEmailNewReleaseFeedSourceItemSchema
>

export const bandcampEmailFansBoughtMusicFeedSourceItemSchema = emailSchema
    .pick({ messageId: true, dateReceived: true, isRead: true })
    .extend({
        type: z.literal('EMAIL.BANDCAMP_FANS_BOUGHT_MUSIC'),
        purchases: bandcampPurchaseSchema.array(),
    })
export type BandcampEmailFansBoughtMusicFeedSourceItem = z.infer<
    typeof bandcampEmailFansBoughtMusicFeedSourceItemSchema
>

export type BandcampEmailFeedSourceItem =
    BandcampEmailNewReleaseFeedSourceItem | BandcampEmailFansBoughtMusicFeedSourceItem

// @TODO:
export const linkStashBandcampTralbumFeedSourceItem = z.never()
export type LinkStashBandcampTralbumFeedSourceItem = z.infer<typeof linkStashBandcampTralbumFeedSourceItem>

export type FeedSourceItem = BandcampEmailFeedSourceItem | LinkStashBandcampTralbumFeedSourceItem
export type FeedSourceItemType = FeedSourceItem['type']
