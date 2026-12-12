import { FeedItemWithPurchases } from '@release-maestro/core'
// eslint-disable-next-line @nx/enforce-module-boundaries -- Shared synthetic fixtures live in fixtures/, per docs/testing.md.
import { fansBoughtMusicFeedItem, mayaFan } from '../../../../../../fixtures/feed.fixture'
import { feedFansTable } from '../../database/drizzle.schema'
import { createTestDatabaseMigratedThrough } from '../../../test/fixtures/database.fixture'
import { FeedBackendRepository } from './feed.backend.repository'

const LAST_MIGRATION_BEFORE_FAN_DATES = '0010_feed-fan-purchases'

const purchaseBy = (name: string, imageUrl: string | null, eventDate: Date): FeedItemWithPurchases => ({
    ...fansBoughtMusicFeedItem,
    id: crypto.randomUUID(),
    eventDate,
    purchases: [
        {
            tralbumUrl: fansBoughtMusicFeedItem.data.tralbumUrl,
            title: null,
            fans: [{ ...mayaFan, name, imageUrl }],
        },
    ],
})

describe('feed fan reported-at migration', () => {
    it('dates existing fans by their latest purchase, so older mail cannot rename them', async () => {
        const database = createTestDatabaseMigratedThrough(LAST_MIGRATION_BEFORE_FAN_DATES)
        try {
            const reportedAt = (date: string) => Math.floor(new Date(date).getTime() / 1000)
            database.sqlite
                .prepare(`INSERT INTO feed_fans (id, profile_url, name, image_url) VALUES (?, ?, ?, ?)`)
                .run('maya', mayaFan.profileUrl, 'Maya (current)', 'https://f4.bcbits.com/img/current.jpg')
            const insertPurchase = database.sqlite.prepare(
                `INSERT INTO feed_purchases (fan_id, bought_url, bought_title, first_reported_at) VALUES (?, ?, ?, ?)`,
            )
            insertPurchase.run('maya', 'https://test.bandcamp.com/album/a', null, reportedAt('2026-09-01'))
            insertPurchase.run('maya', 'https://test.bandcamp.com/album/b', null, reportedAt('2026-10-01'))

            database.migrateToLatest()
            const repository = new FeedBackendRepository(database.client)
            await repository.ingestFeedItems([purchaseBy('Maya (old)', null, new Date('2026-09-15'))])
            await repository.ingestFeedItems([
                purchaseBy('Maya (older)', 'https://f4.bcbits.com/img/old.jpg', new Date('2026-08-01')),
            ])

            expect(database.db.select().from(feedFansTable).all()).toMatchObject([
                {
                    name: 'Maya (current)',
                    imageUrl: 'https://f4.bcbits.com/img/current.jpg',
                    reportedAt: new Date('2026-10-01'),
                },
            ])

            await repository.ingestFeedItems([purchaseBy('Maya (newest)', null, new Date('2026-11-01'))])
            expect(database.db.select().from(feedFansTable).all()).toMatchObject([
                {
                    name: 'Maya (newest)',
                    imageUrl: 'https://f4.bcbits.com/img/current.jpg',
                    reportedAt: new Date('2026-11-01'),
                },
            ])
        } finally {
            database.sqlite.close()
        }
    })
})
