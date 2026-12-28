import { requestContext, type ImportMeasurements } from '../bandcamp/import-measurements'
import { createMainLogger, releaseUrlId } from '../../logging/logger'
import { diagnosticErrorSummary } from '@release-maestro/core'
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
    lookupFailure,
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
const lookupRelease = async (
    bandcampApi: BandcampApiBackendService,
    url: string,
    signal: AbortSignal,
    importId: string,
    measurement?: ImportMeasurements,
    lookup?: number,
): Promise<ResolvedRelease & { parent?: boolean; kept?: boolean }> => {
    for (let attempt = 0; ; attempt++) {
        if (attempt > 0 && measurement) measurement.summary.retries++
        try {
            const { parentAlbumUrl, bandcampUrl } = await requestContext.run({ lookup, retry: attempt }, () =>
                bandcampApi.scrapeTralbumInfo(url, signal, 'import'),
            )
            return { releaseUrl: parentAlbumUrl ?? bandcampUrl ?? url, bandcampUrl, parent: !!parentAlbumUrl }
        } catch (error) {
            if (error instanceof BandcampApiRedirectException) return { releaseUrl: url, kept: true }
            if (
                error instanceof BandcampApiMalformedTralbumDataException ||
                (error instanceof BandcampApiFailedToFetchTralbumException && error.isPermanent)
            ) {
                // A redirect can identify the release even if its page cannot tell us the parent album.
                const bandcampUrl = redirectedBandcampUrl(url, error.url)
                return { releaseUrl: bandcampUrl ?? url, bandcampUrl, kept: true }
            }
            const retryDelay = RELEASE_LOOKUP_RETRY_MS[attempt]
            if (signal.aborted || retryDelay === undefined || !isTransientFailure(error)) throw error
            log.warn('feed.lookup.retry', {
                importId,
                urlId: releaseUrlId(url) ?? null,
                attempt: attempt + 1,
                ...lookupFailure(error),
            })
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
    private skipped = 0
    private newestReceivedAt: Date | null = null

    // What has been saved.
    private exportEnded = false
    private saved = 0
    private resumeReader?: () => void
    private imported = 0
    private readonly newReleases = new Set<string>()
    private failure: { error: unknown } | null = null

    constructor(
        private readonly emailRepo: EmailBackendRepository,
        private readonly feedRepository: FeedBackendRepository,
        private readonly bandcampApi: BandcampApiBackendService,
        private readonly cancellation: AbortSignal,
        private readonly importId: string,
        private readonly measurement?: ImportMeasurements,
    ) {
        this.mailboxName = emailRepo.getMailboxName(this.vendor)
        this.signal = AbortSignal.any([cancellation, this.processingFailure.signal])
    }

    async start(): Promise<Observable<EmailImportProgress>> {
        const checkpoint = this.mailboxName
            ? await this.feedRepository.getEmailImportCheckpoint(this.vendor, this.mailboxName)
            : null
        if (this.measurement) this.measurement.summary.mode = checkpoint ? 'incremental' : 'full'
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
                this.observeQueue()
                resolve()
            }
            this.resumeReader = resume
            this.observeQueue()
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

    private recordExported({ current, total, email }: EmailImportStreamPacket): EmailImportProgress {
        this.exported++
        if (email === null) {
            this.skipped++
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
                const parsed = email && parseBandcampEmail(email)
                const summary = this.measurement?.summary
                if (summary) {
                    if (!email) summary.skipped++
                    else if (!parsed) summary.unrecognized++
                    else if (parsed.type === 'EMAIL.BANDCAMP_NEW_RELEASE') summary.announcements++
                    else summary.purchases++
                }
                return this.queue.enqueue(parsed, (urls, lookups) =>
                    this.measurement?.notification(
                        urls,
                        lookups,
                        url => this.queue.lookup(url),
                        url => this.queue.resolved(url),
                    ),
                )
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
                const batches = this.signal.aborted ? [] : this.queue.takeReady(this.exportEnded)
                this.observeQueue()
                return batches
            }),
        )
    }

    private observeQueue() {
        if (!this.measurement) return
        const { front, behind } = this.queue.blocked
        this.measurement.queue(!this.exportEnded && !this.resumeReader, front, behind)
    }

    private async resolveRelease(url: string): Promise<void> {
        const { albumUrl, bandcampUrl } = await this.feedRepository.findStoredRelease(url)
        if (albumUrl) {
            this.storedAlbums++
            if (this.measurement) this.measurement.summary.stored++
            this.measurement?.resolved(url, 'stored')
            this.queue.resolve(url, { releaseUrl: albumUrl, bandcampUrl })
            return
        }
        const release = await lookupRelease(
            this.bandcampApi,
            bandcampUrl ?? url,
            this.signal,
            this.importId,
            this.measurement,
            this.queue.lookup(url),
        ).catch((error: unknown) => {
            if (!this.signal.aborted) this.measurement?.resolved(url, 'failed')
            if (!this.signal.aborted)
                log.warn('feed.lookup.failed', {
                    importId: this.importId,
                    urlId: releaseUrlId(bandcampUrl ?? url) ?? null,
                    ...lookupFailure(error),
                })
            throw error
        })
        if (release.parent) {
            this.parentAlbums++
            if (this.measurement) this.measurement.summary.parents++
        }
        this.measurement?.resolved(url, release.parent ? 'parent' : release.kept ? 'kept' : 'resolved')
        this.queue.resolve(url, {
            releaseUrl: release.releaseUrl,
            bandcampUrl: bandcampUrl ?? release.bandcampUrl,
        })
    }

    private async save({ emailCount, feedItems }: EmailSaveBatch): Promise<void> {
        // A cancelled or failed import saves nothing more.
        this.signal.throwIfAborted()
        this.measurement?.save(true)
        try {
            await this.feedRepository.ingestFeedItems(
                feedItems,
                this.newReleases,
                this.measurement ? (id, urls) => this.measurement?.committed(id, urls) : undefined,
            )
            if (this.measurement) {
                this.measurement.summary.newlyImported = this.newReleases.size
                this.measurement.summary.items += feedItems.length
                this.measurement.summary.saved += emailCount
            }
        } finally {
            this.measurement?.save(false)
        }
        this.imported += feedItems.length
        this.saved += emailCount
        this.resumeReader?.()
    }

    private finishingUpdate(): EmailImportProgress {
        return { phase: 'finishing', current: this.saved, total: this.exported }
    }

    private async finish(): Promise<EmailImportProgress> {
        // A cancelled export completes too, but only a full pass covers the mailbox.
        if (this.cancellation.aborted) return { phase: 'cancelled' }

        // Never checkpoint past an exported email that was not saved.
        const failure =
            this.failure ??
            (this.queue.size > 0 ? { error: new Error('Email import ended with unresolved emails') } : null)
        if (failure) {
            log.errorEvent('feed.import.pipeline.failed', {
                importId: this.importId,
                ...diagnosticErrorSummary(failure.error),
            })
            return {
                phase: 'error',
                errorMessage:
                    failure.error instanceof Error
                        ? failure.error.message
                        : 'Unknown error during email import',
            }
        }

        log.info('feed.import.grouping', {
            importId: this.importId,
            storedAlbums: this.storedAlbums,
            parentAlbums: this.parentAlbums,
        })
        await this.advanceCheckpoint()
        return {
            phase: 'completed',
            totalProcessed: this.saved,
            totalImported: this.imported,
            newlyImported: this.newReleases.size,
            ...(this.skipped > 0 ? { skippedEmails: this.skipped } : {}),
        }
    }

    private async advanceCheckpoint(): Promise<void> {
        // Skipped emails are retried by the next import, which must therefore start before them.
        const summary = this.measurement?.summary
        if (!this.mailboxName || !this.newestReceivedAt || this.skipped > 0) {
            if (summary) summary.checkpoint = this.skipped ? 'withheld' : 'unchanged'
            return
        }

        // A message dated in the future (a bad server clock) must not hide the mail that really
        // arrives before then
        const coveredUntil = new Date(Math.min(this.newestReceivedAt.getTime(), this.startedAt.getTime()))
        // The import itself succeeded; without a checkpoint the next one is just slower
        await this.feedRepository
            .advanceEmailImportCheckpoint(this.vendor, this.mailboxName, coveredUntil)
            .then(advanced => {
                if (summary) summary.checkpoint = advanced ? 'advanced' : 'unchanged'
            })
            .catch(error => {
                if (summary) summary.checkpoint = 'failed'
                log.errorEvent('feed.import.checkpoint.failed', {
                    importId: this.importId,
                    ...diagnosticErrorSummary(error),
                })
            })
    }
}
