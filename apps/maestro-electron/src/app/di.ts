import Conf from 'conf'
import { AppSettings } from '@release-maestro/core'
import { appPaths } from './app-env'
import { DatabaseClient } from './database/database.client'
import { PersistentStore } from './utils/persistent-store.util'
import { SettingsBackendService } from './services/settings.backend.service'
import { EmailBackendRepository } from './services/email/email.backend.repository'
import { FeedBackendRepository } from './services/feed/feed.backend.repository'
import { FeedBackendService } from './services/feed/feed.backend.service'
import {
    deserializeEmailImportState,
    EmailImportService,
    EmailImportState,
} from './services/feed/email-import.service'
import { BandcampApiBackendService } from './services/bandcamp/bandcamp-api.backend.service'
import { BandcampHistory } from './services/bandcamp/bandcamp-history'
import { BandcampRequestJournal } from './services/bandcamp/bandcamp-request-journal'
import { BandcampHttpClient } from './services/bandcamp/bandcamp-http.client'
import { WebScrapingService } from './services/web-scraping/web-scraping.service'
import { MetadataBackendService } from './services/metadata/metadata.backend.service'
import { SidecarProcessService } from './services/metadata/sidecar-process.service'
import { coverArtCacheDir, resolveMetadataEngineBinaryPath } from './app-env'
import { DiContainer } from './utils/dependency-injection.util'
import { LibraryBrowseRepository } from './services/library/library-browse.repository'
import { LibraryBackendRepository } from './services/library/library.backend.repository'
import { LibraryBackendService } from './services/library/library.backend.service'
import { LibraryFoldersService } from './services/library/library-folders.service'
import { LibraryScanService, LibraryScanState } from './services/library/library-scan.service'

/** `conf` satisfies the store surface; the cast narrows its wider overloads. */
const confStore = <T extends Record<string, unknown>>(cwd: string, configName: string) =>
    new Conf<T>({ cwd, configName }) as unknown as PersistentStore<T>

const journal = new BandcampRequestJournal(new BandcampHistory(appPaths.log))
export const bandcamp = new BandcampHttpClient(undefined, journal)
export const diContainer = new DiContainer({
    providers: [
        {
            provide: DatabaseClient,
            useFactory: () => new DatabaseClient(),
        },
        {
            provide: SettingsBackendService,
            useFactory: () => new SettingsBackendService(confStore<AppSettings>(appPaths.config, 'settings')),
        },
        {
            provide: EmailBackendRepository,
            useFactory: async di => new EmailBackendRepository(await di.get(SettingsBackendService)),
        },
        {
            provide: FeedBackendRepository,
            useFactory: async di =>
                new FeedBackendRepository(await di.get(DatabaseClient), resolve => journal.merged(resolve)),
        },
        {
            provide: BandcampHttpClient,
            useValue: bandcamp,
        },
        {
            provide: BandcampApiBackendService,
            useFactory: async di => new BandcampApiBackendService(await di.get(BandcampHttpClient)),
        },
        {
            provide: WebScrapingService,
            useFactory: async di => new WebScrapingService(await di.get(BandcampHttpClient)),
        },
        {
            provide: FeedBackendService,
            useFactory: async di =>
                new FeedBackendService(
                    await di.get(EmailBackendRepository),
                    await di.get(BandcampApiBackendService),
                    await di.get(FeedBackendRepository),
                    await di.get(SettingsBackendService),
                    journal,
                ),
        },
        {
            provide: EmailImportService,
            useFactory: async di =>
                new EmailImportService(
                    await di.get(FeedBackendService),
                    await di.get(EmailBackendRepository),
                    new Conf<EmailImportState>({
                        cwd: appPaths.data,
                        configName: 'email-import-state',
                        deserialize: deserializeEmailImportState,
                        clearInvalidConfig: true,
                    }),
                    journal,
                ),
        },
        {
            provide: SidecarProcessService,
            useFactory: async () => new SidecarProcessService(await resolveMetadataEngineBinaryPath()),
        },
        {
            provide: MetadataBackendService,
            useFactory: async di =>
                new MetadataBackendService(await di.get(SidecarProcessService), coverArtCacheDir()),
        },
        {
            provide: LibraryBackendRepository,
            useFactory: async di => new LibraryBackendRepository(await di.get(DatabaseClient)),
        },
        {
            provide: LibraryBrowseRepository,
            useFactory: async di => new LibraryBrowseRepository(await di.get(DatabaseClient)),
        },
        {
            provide: LibraryBackendService,
            useFactory: async di =>
                new LibraryBackendService(
                    await di.get(LibraryBackendRepository),
                    await di.get(MetadataBackendService),
                ),
        },
        {
            provide: LibraryFoldersService,
            useFactory: () => new LibraryFoldersService(),
        },
        {
            provide: LibraryScanService,
            useFactory: async di =>
                new LibraryScanService(
                    await di.get(LibraryBackendService),
                    await di.get(SettingsBackendService),
                    await di.get(LibraryFoldersService),
                    confStore<LibraryScanState>(appPaths.data, 'library-state'),
                ),
        },
    ],
})

diContainer.registerOnDestroy(() => journal.history.close())
