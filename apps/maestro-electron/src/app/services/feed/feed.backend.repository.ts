import { and, asc, desc, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm'
import {
    BandcampPurchase,
    bandcampTralbumFeedItem,
    EmailVendor,
    FeedItemMaster,
    FeedItemView,
    feedItemMasterSchema,
    FeedItemWithPurchases,
    normalizeBandcampReleaseUrl,
    isBandcampArtistUrl,
} from '@release-maestro/core'
import { DatabaseClient } from '../../database/database.client'
import {
    feedEmailImportCheckpointsTable,
    feedFansTable,
    feedItemHistoryEntriesTable,
    feedItemsTable,
    feedPurchasesTable,
    feedReleaseUrlsTable,
} from '../../database/drizzle.schema'

// An old card follows a merge only as far as the event it joined. A later announcement
// at the same item ID belongs to a different card.
type MergedItem = { id: string; previousEmailId: string; previousDate: Date; retainedEmailId: string }

type MergedReleases = Map<string, { before: string; after: string }>

type Transaction = Parameters<Parameters<DatabaseClient['db']['transaction']>[0]>[0]

/**
 * Don't create view history entries for feed items that were viewed in the last 3 minutes.
 * This is to prevent spamming the view history when the user is scrolling up and down the feed.
 */
const FEED_VIEW_HISTORY_THROTTLE_TIME_MS = 1000 * 60 * 3

const normalizeUrl = (url: string) => normalizeBandcampReleaseUrl(url) ?? url

/** Timestamps are stored to the second, so compare a stored date with an incoming one at that precision. */
const storedSeconds = (date: Date) => Math.floor(date.getTime() / 1000)

const isAnnouncementAfter = (item: FeedItemMaster, date: Date) =>
    item.source.type === 'EMAIL.BANDCAMP_NEW_RELEASE' && storedSeconds(item.eventDate) > storedSeconds(date)

/** The release URLs an item answers to: its own, its announcement's, and every URL bought through it. */
const releaseUrlsOf = (item: FeedItemWithPurchases): string[] => [
    ...new Set(
        [
            item.dedupeIdentifier,
            item.data.tralbumUrl,
            ...(item.source.type === 'EMAIL.BANDCAMP_NEW_RELEASE'
                ? [
                      item.source.releaseUrl,
                      ...(item.source.originalReleaseUrl ? [item.source.originalReleaseUrl] : []),
                  ]
                : []),
            ...item.purchases.map(purchase => purchase.tralbumUrl),
        ].map(normalizeUrl),
    ),
]

/**
 * The release a merged item shows: the album whenever the incoming item or a stored match names one,
 * so an unavailable track page on reimport cannot undo a known album.
 */
const releaseAfterMerge = (matches: FeedItemMaster[], incoming: FeedItemMaster): FeedItemMaster =>
    incoming.data.tralbumType === 'album'
        ? incoming
        : (matches.find(item => item.data.tralbumType === 'album') ?? incoming)

/**
 * Feed items, their release URLs, and the fans who bought them. Callers read and write
 * {@link FeedItemWithPurchases}; the repository keeps purchases and fans in their own tables.
 */
export class FeedBackendRepository {
    // Open renderer windows can still write to track IDs collapsed during this app session.
    private readonly mergedItemIds = new Map<string, MergedItem>()

    // Only the migration can leave an item without URLs. Take one snapshot per repository,
    // before its first import. The merge query ignores IDs that have since been absorbed.
    private legacyItemsByUrl?: Map<string, string[]>

    constructor(
        private db: DatabaseClient,
        private readonly onMerged?: (resolve: (id: string) => { id: string; changed: boolean }) => void,
    ) {}

    /** The renderer keeps the requested ID for in-place retries. Traffic belongs to the stored card. */
    currentItemId(id: string) {
        return this.resolveItem(id).id
    }

    private resolveItem(id: string, emailId?: string) {
        let alias = this.mergedItemIds.get(id)
        let displayedDate: Date | undefined
        while (alias) {
            if (emailId === alias.previousEmailId) {
                // A chain of merges can pass through a purchase newer than both announcements.
                // Keep the date of the email that was actually on screen.
                displayedDate ??= alias.previousDate
                emailId = alias.retainedEmailId
            }
            id = alias.id
            alias = this.mergedItemIds.get(id)
        }
        return { id, emailId, displayedDate }
    }

    /**
     * Saves imported items. An item that shares a release URL with stored items merges into the
     * oldest of them, which keeps its ID, source, viewed and snoozed state. The others are deleted
     * after their URLs and view history move to it, and their IDs stay addressable as aliases.
     * A viewed item becomes unviewed again when an announcement newer than all merged events arrives, or
     * when it absorbs an item the user has not seen. It then takes that email's date and source.
     *
     * Tracks distinct new or resurfaced cards across committed batches of one import. A card
     * absorbed into an already unseen card adds nothing, even when saved in an earlier batch.
     */
    async ingestFeedItems(
        feedItemsToIngest: FeedItemWithPurchases[],
        newReleases = new Set<string>(),
        committed?: (id: string, urls: string[]) => void,
    ): Promise<number> {
        if (feedItemsToIngest.length == 0) return newReleases.size

        const saved: { id: string; urls: string[] }[] = []
        const fresh: string[] = []
        const aliases = new Map<string, MergedItem>()
        const mergedReleases: MergedReleases = new Map()
        this.db.db.transaction(tx => {
            const itemsWithoutUrls = (this.legacyItemsByUrl ??= this.itemsWithoutUrls(tx))
            for (const incoming of feedItemsToIngest) {
                const urls = releaseUrlsOf(incoming)
                const legacyIds = urls.flatMap(url => itemsWithoutUrls.get(url) ?? [])
                const { id, isNew } = this.saveFeedItem(
                    tx,
                    incoming,
                    urls,
                    legacyIds,
                    aliases,
                    mergedReleases,
                )
                if (committed) saved.push({ id, urls })
                if (isNew) fresh.push(id)
                // URLs the item already owns are kept as they are.
                tx.insert(feedReleaseUrlsTable)
                    .values(urls.map(url => ({ url, feedItemId: id })))
                    .onConflictDoNothing()
                    .run()
                // A custom link can resolve long after the item was created, and its announcement
                // need not be the one displayed. Keep the target with the link that supplied it.
                const { source } = incoming
                if (source.type === 'EMAIL.BANDCAMP_NEW_RELEASE' && source.originalReleaseUrl) {
                    tx.update(feedReleaseUrlsTable)
                        .set({ bandcampUrl: source.releaseUrl })
                        .where(eq(feedReleaseUrlsTable.url, source.originalReleaseUrl))
                        .run()
                }
                this.savePurchases(tx, incoming)
            }
        })
        // Publish aliases only after the transaction commits.
        for (const id of fresh) newReleases.add(id)
        for (const [id, alias] of aliases) {
            newReleases.delete(id)
            this.mergedItemIds.set(id, alias)
        }
        if (mergedReleases.size)
            this.onMerged?.(id => {
                const original = mergedReleases.get(id)
                if (!original) return { id, changed: false }
                const retained = this.currentItemId(id)
                const final = mergedReleases.get(retained)?.after ?? original.after
                return { id: retained, changed: original.before !== final }
            })
        for (const row of saved) committed?.(this.resolveItem(row.id).id, row.urls)
        return newReleases.size
    }

    /**
     * Legacy items that own no release URLs, by their normalized dedupe identifier. The migration
     * gave each URL to the oldest item naming it in any form, so a newer duplicate kept none. Import
     * absorbs such an item into the release it names; every item it saves owns its URLs.
     */
    private itemsWithoutUrls(tx: Transaction): Map<string, string[]> {
        const rows = tx
            .select({ id: feedItemsTable.id, dedupeIdentifier: feedItemsTable.dedupeIdentifier })
            .from(feedItemsTable)
            .where(
                notInArray(
                    feedItemsTable.id,
                    tx.select({ id: feedReleaseUrlsTable.feedItemId }).from(feedReleaseUrlsTable),
                ),
            )
            .all()
        const byUrl = new Map<string, string[]>()
        for (const { id, dedupeIdentifier } of rows) {
            const url = normalizeUrl(dedupeIdentifier)
            byUrl.set(url, [...(byUrl.get(url) ?? []), id])
        }
        return byUrl
    }

    /**
     * Inserts the item, or merges it into the oldest stored item that owns one of its URLs or is a
     * legacy item naming one of them. Returns the ID it is saved under, and whether a viewed item
     * became unviewed.
     */
    private saveFeedItem(
        tx: Transaction,
        { purchases: _purchases, ...incoming }: FeedItemWithPurchases,
        urls: string[],
        legacyIds: string[],
        aliases: Map<string, MergedItem>,
        mergedReleases: MergedReleases,
    ): { id: string; isNew: boolean } {
        const [retained, ...absorbed] = tx
            .select()
            .from(feedItemsTable)
            .where(
                and(
                    eq(feedItemsTable.type, incoming.type),
                    or(
                        inArray(
                            feedItemsTable.id,
                            tx
                                .select({ id: feedReleaseUrlsTable.feedItemId })
                                .from(feedReleaseUrlsTable)
                                .where(inArray(feedReleaseUrlsTable.url, urls)),
                        ),
                        // Absorbing it also keeps its dedupe identifier from colliding with the one
                        // the merge writes.
                        inArray(feedItemsTable.id, legacyIds),
                    ),
                ),
            )
            .orderBy(asc(feedItemsTable.ingestedAt), sql`rowid`)
            .all()
            .map(row => ({
                ...feedItemMasterSchema.parse(row),
                latestMergedEventAt: row.latestMergedEventAt,
            }))
        if (!retained) {
            tx.insert(feedItemsTable).values(incoming).run()
            return { id: incoming.id, isNew: true }
        }
        // The retained card can still show an earlier single. Remember the dates of the other
        // items too, so rereading an already viewed album never clears the single's snooze.
        const latestMergedEventAt = [retained, ...absorbed].reduce((latest, item) => {
            const covered = item.latestMergedEventAt ?? item.eventDate
            return covered > latest ? covered : latest
        }, retained.eventDate)
        const isNewerAnnouncement = isAnnouncementAfter(incoming, latestMergedEventAt)
        // An unseen item brings a viewed one back. Even if both are unseen, show the newer
        // announcement so leaving the older card in another window cannot dismiss the new one.
        const unseenAbsorbed = absorbed.filter(
            item =>
                !item.lastViewedAt &&
                (retained.lastViewedAt !== null || isAnnouncementAfter(item, retained.eventDate)),
        )
        // Choose the newest qualifying email. Only a previously viewed item counts as newly imported.
        const resurfacedBy = [...(isNewerAnnouncement ? [incoming] : []), ...unseenAbsorbed].reduce<
            FeedItemMaster | undefined
        >((newest, item) => (!newest || item.eventDate > newest.eventDate ? item : newest), undefined)

        const absorbedIds = absorbed.map(item => item.id)
        if (absorbedIds.length > 0) {
            tx.update(feedReleaseUrlsTable)
                .set({ feedItemId: retained.id })
                .where(inArray(feedReleaseUrlsTable.feedItemId, absorbedIds))
                .run()
            tx.update(feedItemHistoryEntriesTable)
                .set({ feedItemId: retained.id })
                .where(inArray(feedItemHistoryEntriesTable.feedItemId, absorbedIds))
                .run()
            tx.delete(feedItemsTable).where(inArray(feedItemsTable.id, absorbedIds)).run()
            for (const item of absorbed) {
                aliases.set(item.id, {
                    id: retained.id,
                    previousEmailId: item.source.messageId,
                    previousDate: item.eventDate,
                    retainedEmailId: (resurfacedBy ? item : retained).source.messageId,
                })
            }
        }
        const release = releaseAfterMerge([retained, ...absorbed], incoming)
        // The oldest ID survives even when it belonged to a track. A hydration
        // belongs to the release loaded, independently of which ID survives.
        if (absorbed.length || retained.data.tralbumUrl !== release.data.tralbumUrl) {
            const after = normalizeUrl(release.data.tralbumUrl)
            for (const item of [retained, ...absorbed]) {
                const before = mergedReleases.get(item.id)?.before ?? normalizeUrl(item.data.tralbumUrl)
                mergedReleases.set(item.id, { before, after })
            }
        }
        const displayed = resurfacedBy ?? retained
        // Another notification can resolve the same custom link. Refresh just the link, keeping
        // the displayed email's identity and metadata.
        const source = displayed.source
        const redirect = incoming.source
        const resolvedSource =
            source.type === 'EMAIL.BANDCAMP_NEW_RELEASE' &&
            redirect.type === 'EMAIL.BANDCAMP_NEW_RELEASE' &&
            redirect.originalReleaseUrl === source.releaseUrl
                ? { ...source, originalReleaseUrl: source.releaseUrl, releaseUrl: redirect.releaseUrl }
                : resurfacedBy?.source
        tx.update(feedItemsTable)
            .set({
                dedupeIdentifier: release.dedupeIdentifier,
                data: release.data,
                latestMergedEventAt: latestMergedEventAt > displayed.eventDate ? latestMergedEventAt : null,
                source: resolvedSource,
                ...(resurfacedBy && {
                    lastViewedAt: null,
                    isSnoozed: false,
                    eventDate: resurfacedBy.eventDate,
                }),
            })
            .where(eq(feedItemsTable.id, retained.id))
            .run()
        return { id: retained.id, isNew: !!resurfacedBy && retained.lastViewedAt !== null }
    }

    /**
     * Records each fan once per profile URL, named and pictured by the newest notification (a photo is
     * kept when a notification has none), and each purchase once per fan and bought URL, dated by the
     * first notification that reported it. Import can read older mail after newer mail.
     */
    private savePurchases(tx: Transaction, { purchases, eventDate }: FeedItemWithPurchases): void {
        for (const purchase of purchases) {
            const boughtUrl = normalizeUrl(purchase.tralbumUrl)
            for (const fan of purchase.fans) {
                const hasNewerPhoto = sql`excluded.image_reported_at is not null and
                    (${feedFansTable.imageReportedAt} is null or excluded.image_reported_at >= ${feedFansTable.imageReportedAt})`
                const { id: fanId } = tx
                    .insert(feedFansTable)
                    .values({
                        id: crypto.randomUUID(),
                        ...fan,
                        reportedAt: eventDate,
                        imageReportedAt: fan.imageUrl ? eventDate : null,
                    })
                    .onConflictDoUpdate({
                        target: feedFansTable.profileUrl,
                        set: {
                            name: sql`case when excluded.reported_at >= ${feedFansTable.reportedAt} then excluded.name else ${feedFansTable.name} end`,
                            imageUrl: sql`case when ${hasNewerPhoto}
                                then excluded.image_url else ${feedFansTable.imageUrl} end`,
                            imageReportedAt: sql`case when ${hasNewerPhoto}
                                then excluded.image_reported_at else ${feedFansTable.imageReportedAt} end`,
                            reportedAt: sql`max(${feedFansTable.reportedAt}, excluded.reported_at)`,
                        },
                    })
                    .returning({ id: feedFansTable.id })
                    .get()
                tx.insert(feedPurchasesTable)
                    .values({ fanId, boughtUrl, boughtTitle: purchase.title, firstReportedAt: eventDate })
                    .onConflictDoUpdate({
                        target: [feedPurchasesTable.fanId, feedPurchasesTable.boughtUrl],
                        set: {
                            boughtTitle: sql`coalesce(${feedPurchasesTable.boughtTitle}, excluded.bought_title)`,
                            firstReportedAt: sql`min(${feedPurchasesTable.firstReportedAt}, excluded.first_reported_at)`,
                        },
                    })
                    .run()
            }
        }
    }

    /** Joins each item's purchases through its release URLs, in the order they were first recorded. */
    private withPurchases(items: FeedItemMaster[]): FeedItemWithPurchases[] {
        if (items.length === 0) return []
        const rows = this.db.db
            .select({
                feedItemId: feedReleaseUrlsTable.feedItemId,
                tralbumUrl: feedPurchasesTable.boughtUrl,
                title: feedPurchasesTable.boughtTitle,
                name: feedFansTable.name,
                profileUrl: feedFansTable.profileUrl,
                imageUrl: feedFansTable.imageUrl,
            })
            .from(feedReleaseUrlsTable)
            .innerJoin(feedPurchasesTable, eq(feedPurchasesTable.boughtUrl, feedReleaseUrlsTable.url))
            .innerJoin(feedFansTable, eq(feedFansTable.id, feedPurchasesTable.fanId))
            .where(
                inArray(
                    feedReleaseUrlsTable.feedItemId,
                    items.map(item => item.id),
                ),
            )
            .orderBy(sql`${feedPurchasesTable}.rowid`)
            .all()

        const purchasesByItem = new Map<string, Map<string, BandcampPurchase>>()
        for (const { feedItemId, tralbumUrl, title, ...fan } of rows) {
            const purchases = purchasesByItem.get(feedItemId) ?? new Map<string, BandcampPurchase>()
            const purchase = purchases.get(tralbumUrl) ?? { tralbumUrl, title, fans: [] }
            purchase.fans.push(fan)
            purchases.set(tralbumUrl, purchase)
            purchasesByItem.set(feedItemId, purchases)
        }
        return items.map(item => ({
            ...item,
            purchases: [...(purchasesByItem.get(item.id)?.values() ?? [])],
        }))
    }

    async listFeedItems({
        index,
        count,
        excludedIds = [],
        snoozeHours,
    }: {
        index: number
        count: number
        excludedIds?: string[]
        snoozeHours: number
    }): Promise<FeedItemWithPurchases[]> {
        const snoozedBefore = new Date(Date.now() - snoozeHours * 60 * 60 * 1000)
        const items = await this.db.db
            .select()
            .from(feedItemsTable)
            .where(
                and(
                    excludedIds.length > 0
                        ? sql`${feedItemsTable.id} not in (select value from json_each(${JSON.stringify(excludedIds.map(id => this.resolveItem(id).id))}))`
                        : undefined,
                    or(
                        isNull(feedItemsTable.lastViewedAt),
                        and(
                            eq(feedItemsTable.isSnoozed, true),
                            lt(feedItemsTable.lastViewedAt, snoozedBefore),
                        ),
                    ),
                ),
            )
            .orderBy(desc(feedItemsTable.eventDate))
            .limit(count)
            .offset(index)

        return this.withPurchases(items.map(item => feedItemMasterSchema.parse(item)))
    }

    async hasFeedItems(): Promise<boolean> {
        const items = await this.db.db.select().from(feedItemsTable).limit(1)

        return items.length > 0
    }

    /** Open windows may still address IDs merged into an album during the current app session. */
    async getFeedItems(ids: string[]): Promise<FeedItemWithPurchases[]> {
        const requested = [...new Set(ids)].map(id => ({ id, resolvedId: this.resolveItem(id).id }))
        const rows = await this.db.db
            .select()
            .from(feedItemsTable)
            .where(
                inArray(
                    feedItemsTable.id,
                    requested.map(item => item.resolvedId),
                ),
            )
        const items = this.withPurchases(rows.map(row => feedItemMasterSchema.parse(row)))
        const byId = new Map(items.map(item => [item.id, item]))
        return requested.flatMap(({ id, resolvedId }) => {
            const item = byId.get(resolvedId)
            return item ? [{ ...item, id }] : []
        })
    }

    /**
     * The redirect and parent album are independent. A standalone track keeps its Bandcamp
     * address but needs another lookup in case it has since joined an album.
     */
    async findStoredRelease(url: string): Promise<{ albumUrl?: string; bandcampUrl?: string }> {
        const [row] = await this.db.db
            .select({ data: feedItemsTable.data, bandcampUrl: feedReleaseUrlsTable.bandcampUrl })
            .from(feedReleaseUrlsTable)
            .innerJoin(feedItemsTable, eq(feedItemsTable.id, feedReleaseUrlsTable.feedItemId))
            .where(eq(feedReleaseUrlsTable.url, normalizeUrl(url)))
        if (!row || (!row.bandcampUrl && !isBandcampArtistUrl(url))) return {}
        const data = bandcampTralbumFeedItem.shape.data.parse(row.data)
        return {
            albumUrl: data.tralbumType === 'album' ? data.tralbumUrl : undefined,
            bandcampUrl: row.bandcampUrl ?? undefined,
        }
    }

    async getEmailImportCheckpoint(vendor: EmailVendor, mailboxName: string): Promise<Date | null> {
        const [checkpoint] = await this.db.db
            .select({ newestReceivedAt: feedEmailImportCheckpointsTable.newestReceivedAt })
            .from(feedEmailImportCheckpointsTable)
            .where(
                and(
                    eq(feedEmailImportCheckpointsTable.vendor, vendor),
                    eq(feedEmailImportCheckpointsTable.mailboxName, mailboxName),
                ),
            )

        return checkpoint?.newestReceivedAt ?? null
    }

    /** Never moves a checkpoint backwards, e.g. when the newest message was deleted from the mailbox. */
    async advanceEmailImportCheckpoint(
        vendor: EmailVendor,
        mailboxName: string,
        newestReceivedAt: Date,
    ): Promise<boolean> {
        const result = await this.db.db
            .insert(feedEmailImportCheckpointsTable)
            .values({ vendor, mailboxName, newestReceivedAt })
            .onConflictDoUpdate({
                target: [feedEmailImportCheckpointsTable.vendor, feedEmailImportCheckpointsTable.mailboxName],
                set: { newestReceivedAt },
                setWhere: sql`${feedEmailImportCheckpointsTable.newestReceivedAt} < excluded.newest_received_at`,
            })
            .run()
        return result.changes > 0
    }

    async markFeedItemViewed(view: FeedItemView): Promise<void> {
        const { id, emailId, displayedDate } = this.resolveItem(view.id, view.emailId)
        this.db.db.transaction(tx => {
            const row = tx.select().from(feedItemsTable).where(eq(feedItemsTable.id, id)).get()
            if (!row) throw new Error(`Feed item with id ${id} not found`)
            const item = feedItemMasterSchema.parse(row)
            if (
                item.source.messageId !== emailId ||
                (displayedDate && isAnnouncementAfter(item, displayedDate))
            )
                return

            const now = new Date()
            tx.update(feedItemsTable)
                .set({ isSnoozed: view.isSnoozed, lastViewedAt: now })
                .where(eq(feedItemsTable.id, id))
                .run()

            if (
                !item.lastViewedAt ||
                now.getTime() - item.lastViewedAt.getTime() > FEED_VIEW_HISTORY_THROTTLE_TIME_MS
            ) {
                tx.insert(feedItemHistoryEntriesTable)
                    .values({ id: crypto.randomUUID(), feedItemId: id, ts: now })
                    .run()
            }
        })
    }
}
