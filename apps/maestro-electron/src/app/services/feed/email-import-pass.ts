import { ApplicationError } from '@release-maestro/core'
import { createMainLogger, releaseUrlId } from '../../logging/logger'
import { setTimeout as waitForRetry } from 'node:timers/promises'
import {
    catchError,
    concat,
    concatMap,
    connect,
    defer,
    dematerialize,
    EMPTY,
    endWith,
    filter,
    ignoreElements,
    map,
    materialize,
    merge,
    mergeAll,
    mergeMap,
    Observable,
} from 'rxjs'
import {
    EmailImportProgress,
    EmailImportStreamPacket,
    EmailVendor,
    FetchFailedException,
} from '@release-maestro/core'
import { BandcampApiBackendService, redirectedBandcampUrl } from '../bandcamp/bandcamp-api.backend.service'
import {
    BandcampApiFailedToFetchTralbumException,
    BandcampApiMalformedTralbumDataException,
    BandcampApiRedirectException,
    lookupStatus,
} from '../bandcamp/bandcamp-api.exceptions'
import { parseBandcampEmail } from '../bandcamp/bandcamp.email-parser'
import { EmailBackendRepository } from '../email/email.backend.repository'
import {
    EMAIL_IMPORT_SAVE_BATCH_SIZE,
    EmailImportQueue,
    EmailSaveBatch,
    ResolvedRelease,
} from './email-import-queue'
import { FeedBackendRepository } from './feed.backend.repository'

const log = createMainLogger('feed')
/**
 * How far before the import checkpoint the next import starts reading. A message can land in the
 * mailbox after a newer one already has (sync lag, a Mac that was offline), and its date received is
 * then older than the checkpoint. Re-reading this window catches it; dedupe keeps the re-read from
 * creating duplicate feed items.
 */
const EMAIL_IMPORT_CHECKPOINT_OVERLAP_MS = 1000 * 60 * 60 * 24
// Keeps the request gate's background slots filled; the gate owns the network limit.
const MAX_RELEASE_LOOKUPS = 8
const RELEASE_LOOKUP_RETRY_MS = [250, 1000]

/**
 * Worth another attempt: the network or Bandcamp's servers failed. A failure that outlasts the
 * retries fails the import, and the next import retries it. Bandcamp's own rate limit is not retried
 * here, because the HTTP client already waits out cooldowns for imports.
 */
const isTransientFailure = (error: unknown) =>
    error instanceof FetchFailedException ||
    (error instanceof BandcampApiFailedToFetchTralbumException &&
        (error.status >= 500 || error.status === 408))

/** Keep the email link when a page cannot identify its album or its Bandcamp address. */
type Fallback = 'redirectFallbacks' | 'malformedFallbacks' | 'permanentHttpFallbacks'
const lookupRelease = async (
    bandcampApi: BandcampApiBackendService,
    url: string,
    signal: AbortSignal,
    importId: string,
): Promise<ResolvedRelease & { parent?: boolean; fallback?: Fallback }> => {
    for (let attempt = 0; ; attempt++) {
        try {
            const { parentAlbumUrl, bandcampUrl } = await bandcampApi.scrapeTralbumInfo(url, signal, 'import')
            return { releaseUrl: parentAlbumUrl ?? bandcampUrl ?? url, bandcampUrl, parent: !!parentAlbumUrl }
        } catch (error) {
            if (error instanceof BandcampApiRedirectException)
                return { releaseUrl: url, fallback: 'redirectFallbacks' }
            if (
                error instanceof BandcampApiMalformedTralbumDataException ||
                (error instanceof BandcampApiFailedToFetchTralbumException && error.isPermanent)
            ) {
                // A redirect can identify the release even if its page cannot tell us the parent album.
                const bandcampUrl = redirectedBandcampUrl(url, error.url)
                return {
                    releaseUrl: bandcampUrl ?? url,
                    bandcampUrl,
                    fallback:
                        error instanceof BandcampApiMalformedTralbumDataException
                            ? 'malformedFallbacks'
                            : 'permanentHttpFallbacks',
                }
            }
            const retryDelay = RELEASE_LOOKUP_RETRY_MS[attempt]
            if (signal.aborted || retryDelay === undefined || !isTransientFailure(error)) throw error
            log.warn(
                'feed.lookup.retry',
                {
                    importId,
                    urlId: releaseUrlId(url) ?? null,
                    attempt: attempt + 1,
                    ...lookupStatus(error),
                },
                error,
            )
            await waitForRetry(retryDelay, undefined, { signal })
        }
    }
}

/** What can make the front of the import queue ready to save. */
type QueueChange = 'email-queued' | 'release-resolved' | 'export-ended'

/**
 * One import: exports the configured mailbox, turns its Bandcamp notifications into feed items and
 * saves them, then advances the mailbox's import checkpoint when the pass covered every email.
 *
 * Its progress stream has three parts, in this order of responsibility:
 *
 * 1. Export progress: `processing` for each exported email, then `finishing` when the export ends.
 * 2. Save progress: release lookups run concurrently, while saves follow export order. Once the
 *    export has ended, each save reports `finishing` with the number of emails saved so far.
 * 3. Exactly one terminal update, `completed`, `cancelled` or `error`, once the export has stopped
 *    and every queued save has settled.
 *
 * A processing failure stops the export too, because the remaining emails could not be saved in
 * order. Only a completed pass without skipped emails advances the checkpoint.
 */
export class EmailImportPass {
    private readonly vendor: EmailVendor = 'APPLE_MAIL'
    private readonly startedAt = new Date()
    /** The mailbox when the import starts, which is the one it exports and checkpoints. */
    private readonly mailboxName: string | null
    private readonly queue = new EmailImportQueue()
    private readonly processingFailure = new AbortController()
    /** Stops the export, the lookups and the saves: the user cancelled, or processing failed. */
    private readonly signal: AbortSignal

    // What the export delivered.
    private storedAlbums = 0
    private parentAlbums = 0
    private exported = 0
    private total = 0
    private unrecognized = 0
    private purchaseEmailsWithoutLinks = 0
    private skipped = 0
    private readonly outcomes = {
        scriptFailures: 0,
        dataReadFailures: 0,
        missingHtml: 0,
        htmlReadFailures: 0,
        invalidEmails: 0,
        redirectFallbacks: 0,
        malformedFallbacks: 0,
        permanentHttpFallbacks: 0,
    }
    private newestReceivedAt: Date | null = null

    // What has been saved.
    private exportEnded = false
    private saved = 0
    private resumeReader?: () => void
    private imported = 0
    /** Viewed releases a newer email brought back; the feed shows them like new ones. */
    private resurfaced = 0
    private failure: { error: unknown } | null = null

    constructor(
        private readonly emailRepo: EmailBackendRepository,
        private readonly feedRepository: FeedBackendRepository,
        private readonly bandcampApi: BandcampApiBackendService,
        private readonly cancellation: AbortSignal,
        private readonly importId: string,
    ) {
        this.mailboxName = emailRepo.getMailboxName(this.vendor)
        this.signal = AbortSignal.any([cancellation, this.processingFailure.signal])
    }

    async start(): Promise<Observable<EmailImportProgress>> {
        const checkpoint = this.mailboxName
            ? await this.feedRepository.getEmailImportCheckpoint(this.vendor, this.mailboxName)
            : null
        log.info('feed.import.export', {
            importId: this.importId,
            exportMode: checkpoint ? 'incremental' : 'full',
        })
        const receivedSince = checkpoint
            ? new Date(checkpoint.getTime() - EMAIL_IMPORT_CHECKPOINT_OVERLAP_MS)
            : null
        const emails$ = await this.emailRepo.loadEmails(
            this.vendor,
            this.signal,
            this.mailboxName,
            receivedSince,
            () => this.waitForCapacity(),
        )

        return concat(
            // One export feeds both progress streams. connect subscribes them before the export
            // starts, so a cold source would not run twice.
            emails$.pipe(connect(shared$ => merge(this.exportProgress(shared$), this.saveProgress(shared$)))),
            defer(() => this.finish()),
        )
    }

    /**
     * Apple Mail reads one file at a time. Let it prepare the next batch during a save, then
     * leave further bodies in the export directory until the oldest lookup and save finish.
     * Cancellation or failure must also release the reader so the export can settle.
     */
    private waitForCapacity(): Promise<void> | void {
        if (this.signal.aborted || this.exported - this.saved < 2 * EMAIL_IMPORT_SAVE_BATCH_SIZE) return
        return new Promise<void>(resolve => {
            const resume = () => {
                this.signal.removeEventListener('abort', resume)
                this.resumeReader = undefined
                resolve()
            }
            this.resumeReader = resume
            this.signal.addEventListener('abort', resume, { once: true })
        })
    }

    private exportProgress(emails$: Observable<EmailImportStreamPacket>): Observable<EmailImportProgress> {
        return concat(
            emails$.pipe(map(packet => this.recordExported(packet))),
            defer(() => (this.exported > 0 && !this.signal.aborted ? [this.finishingUpdate()] : [])),
        ).pipe(
            // A failed export also ends the save progress, which reports it once.
            catchError(() => EMPTY),
        )
    }

    private recordExported({
        current,
        total,
        email,
        skipReason,
    }: EmailImportStreamPacket): EmailImportProgress {
        this.total = total
        this.exported++
        if (email === null) {
            this.skipped++
            this.outcomes[skipReason]++
        } else {
            const receivedAt = new Date(email.dateReceived)
            if (receivedAt.getTime() > (this.newestReceivedAt?.getTime() ?? -Infinity)) {
                this.newestReceivedAt = receivedAt
            }
        }
        return {
            phase: 'processing',
            current,
            total,
            // @TODO: this needs to be localized
            message: email?.subject.replace(/�/g, '') ?? '',
        }
    }

    private saveProgress(emails$: Observable<EmailImportStreamPacket>): Observable<EmailImportProgress> {
        return this.readyBatches(emails$).pipe(
            // Saves run one at a time, in export order. The end of the stream queues behind them,
            // so a lookup failure cannot end the import while an earlier save is still writing.
            materialize(),
            concatMap(async notification => {
                if (notification.kind === 'N') await this.save(notification.value)
                return notification
            }),
            dematerialize(),
            filter(() => this.exportEnded && !this.signal.aborted),
            map(() => this.finishingUpdate()),
            catchError((error: unknown) => {
                this.failure = { error }
                // The remaining emails cannot be saved in order. Stop the export; once it has
                // stopped, the terminal update reports the failure.
                this.processingFailure.abort()
                return EMPTY
            }),
        )
    }

    /** Save batches in export order, released as the export and the release lookups allow. */
    private readyBatches(emails$: Observable<EmailImportStreamPacket>): Observable<EmailSaveBatch> {
        return emails$.pipe(
            // Each exported email joins the queue, and names the releases that need a lookup.
            map(({ email }) => {
                const notification = email && parseBandcampEmail(email)
                if (email && !notification) this.unrecognized++
                if (
                    notification?.type === 'EMAIL.BANDCAMP_FANS_BOUGHT_MUSIC' &&
                    !notification.purchases.length
                )
                    this.purchaseEmailsWithoutLinks++
                return this.queue.enqueue(notification)
            }),
            // Share each email's lookups between the queue, the lookups, and the end of the export.
            connect(lookups$ =>
                merge(
                    lookups$.pipe(map((): QueueChange => 'email-queued')),
                    lookups$.pipe(
                        mergeAll(),
                        mergeMap(url => this.resolveRelease(url), MAX_RELEASE_LOOKUPS),
                        map((): QueueChange => 'release-resolved'),
                    ),
                    lookups$.pipe(ignoreElements(), endWith<QueueChange>('export-ended')),
                ),
            ),
            mergeMap(change => {
                if (change === 'export-ended') this.exportEnded = true
                return this.signal.aborted ? [] : this.queue.takeReady(this.exportEnded)
            }),
        )
    }

    private async resolveRelease(url: string): Promise<void> {
        const { albumUrl, bandcampUrl } = await this.feedRepository.findStoredRelease(url)
        if (albumUrl) {
            this.storedAlbums++
            this.queue.resolve(url, { releaseUrl: albumUrl, bandcampUrl })
            return
        }
        const release = await lookupRelease(
            this.bandcampApi,
            bandcampUrl ?? url,
            this.signal,
            this.importId,
        ).catch((error: unknown) => {
            if (!this.signal.aborted)
                log.warn(
                    'feed.lookup.failed',
                    {
                        importId: this.importId,
                        urlId: releaseUrlId(bandcampUrl ?? url) ?? null,
                        ...lookupStatus(error),
                    },
                    error,
                )
            throw error
        })
        if (release.fallback) this.outcomes[release.fallback]++
        if (release.parent) this.parentAlbums++
        this.queue.resolve(url, {
            releaseUrl: release.releaseUrl,
            bandcampUrl: bandcampUrl ?? release.bandcampUrl,
        })
    }

    private async save({ emailCount, feedItems }: EmailSaveBatch): Promise<void> {
        // A cancelled or failed import saves nothing more.
        this.signal.throwIfAborted()
        this.resurfaced += await this.feedRepository.ingestFeedItems(feedItems)
        this.imported += feedItems.length
        const previous = this.saved
        this.saved += emailCount
        // Report committed progress on large passes, even if a later lookup stalls.
        if (previous === 0 || Math.floor(previous / 100) !== Math.floor(this.saved / 100)) {
            log.info('feed.import.progress', {
                importId: this.importId,
                total: this.total,
                exported: this.exported,
                processed: this.saved,
                imported: this.imported,
                skipped: this.skipped,
                ...this.outcomes,
                unrecognized: this.unrecognized,
                purchaseEmailsWithoutLinks: this.purchaseEmailsWithoutLinks,
            })
        }
        this.resumeReader?.()
    }

    private finishingUpdate(): EmailImportProgress {
        return { phase: 'finishing', current: this.saved, total: this.exported }
    }

    private async finish(): Promise<EmailImportProgress> {
        log.info('feed.import.grouping', {
            importId: this.importId,
            skipped: this.skipped,
            ...this.outcomes,
            unrecognized: this.unrecognized,
            purchaseEmailsWithoutLinks: this.purchaseEmailsWithoutLinks,
            storedAlbums: this.storedAlbums,
            parentAlbums: this.parentAlbums,
        })
        // A cancelled export completes too, but only a full pass covers the mailbox.
        if (this.cancellation.aborted) return { phase: 'cancelled' }

        // Never checkpoint past an exported email that was not saved.
        const failure =
            this.failure ??
            (this.queue.size > 0
                ? {
                      error: new ApplicationError(
                          'IMPORT_UNRESOLVED_EMAILS',
                          'Email import ended with unresolved emails',
                      ),
                  }
                : null)
        if (failure) {
            log.error('feed.import.pipeline.failed', failure.error, {
                importId: this.importId,
            })
            return {
                phase: 'error',
                errorMessage:
                    failure.error instanceof Error
                        ? failure.error.message
                        : 'Unknown error during email import',
            }
        }

        await this.advanceCheckpoint()
        return {
            phase: 'completed',
            totalProcessed: this.saved,
            totalImported: this.imported,
            newlyImported:
                (await this.feedRepository.countItemsIngestedAfterDate(this.startedAt)) + this.resurfaced,
            ...(this.skipped > 0 ? { skippedEmails: this.skipped } : {}),
        }
    }

    private async advanceCheckpoint(): Promise<void> {
        // Skipped emails are retried by the next import, which must therefore start before them.
        if (!this.mailboxName || !this.newestReceivedAt || this.skipped > 0) return

        // A message dated in the future (a bad server clock) must not hide the mail that really
        // arrives before then
        const coveredUntil = new Date(Math.min(this.newestReceivedAt.getTime(), this.startedAt.getTime()))
        // The import itself succeeded; without a checkpoint the next one is just slower
        await this.feedRepository
            .advanceEmailImportCheckpoint(this.vendor, this.mailboxName, coveredUntil)
            .catch(error =>
                log.error('feed.import.checkpoint.failed', error, {
                    importId: this.importId,
                }),
            )
    }
}
