import { FeedItemWithPurchases } from '@release-maestro/core'
import { feedItemsTable } from '../../database/drizzle.schema'
import { createTestDatabaseMigratedThrough } from '../../../test/fixtures/database.fixture'
import { bandcampFeedItem } from '../../../test/fixtures/feed.fixture'
import { FeedBackendRepository } from './feed.backend.repository'

const LAST_MIGRATION_BEFORE_RELEASE_URLS = '0009_mae-9-email-import-checkpoints'

/** An announcement whose dedupe identifier, release URL and source URL are all `url`. */
const announcementOf = (id: string, url: string): FeedItemWithPurchases => {
    const item = bandcampFeedItem(id, new Date('2026-09-01T10:00:00Z'))
    if (item.source.type !== 'EMAIL.BANDCAMP_NEW_RELEASE') throw new Error('Expected an announcement')
    return {
        ...item,
        dedupeIdentifier: url,
        data: { tralbumUrl: url, tralbumType: 'album' },
        source: { ...item.source, releaseUrl: url },
    }
}

describe('feed release URLs migration', () => {
    it.each([
        'http://test.bandcamp.com/album/old',
        'https://test.bandcamp.com/album/old/',
        'https://test.bandcamp.com/album/old?from=email',
        'https://test.bandcamp.com/album/old#artwork',
    ])('lets a reimport find an announcement an earlier parser saved as %s', async legacyUrl => {
        const database = createTestDatabaseMigratedThrough(LAST_MIGRATION_BEFORE_RELEASE_URLS)
        try {
            // Seed the 0009 layout without relying on columns added by later migrations.
            const item = announcementOf('legacy', legacyUrl)
            database.sqlite
                .prepare(
                    `INSERT INTO feed_items
                    (id, type, dedupe_identifier, data, source, ingested_at, event_date, is_snoozed)
                    VALUES (?, ?, ?, ?, ?, 1, 1, 0)`,
                )
                .run(item.id, item.type, legacyUrl, JSON.stringify(item.data), JSON.stringify(item.source))

            database.migrateToLatest()
            await new FeedBackendRepository(database.client).ingestFeedItems([
                announcementOf('reimport', 'https://test.bandcamp.com/album/old'),
            ])

            expect(database.db.select({ id: feedItemsTable.id }).from(feedItemsTable).all()).toEqual([
                { id: 'legacy' },
            ])
        } finally {
            database.sqlite.close()
        }
    })
})
