import { computed, inject, Injectable, linkedSignal } from '@angular/core'
import { toSignal } from '@angular/core/rxjs-interop'
import {
    assertUnreachable,
    delayLabels,
    EmailImportProgressUpdate,
    EmailImportTrigger,
    FeedItemView,
    HydratedFeedItem,
    ScrapedLinkMetadata,
    USE_SAME_MESSAGE,
} from '@release-maestro/core'
import { EMPTY, merge, Subject, switchMap, timer, map, of } from 'rxjs'
import { UiSideException } from '../../shared/ui-facing.exceptions'
import { ElectronService } from './electron/electron.service'

export type RunningEmailImportUpdate = Extract<
    EmailImportProgressUpdate,
    { phase: 'started' | 'processing' | 'finishing' }
>

/** Whether the import can still be cancelled, and blocks starting another. */
export function isEmailImportRunning(
    update: EmailImportProgressUpdate | null,
): update is RunningEmailImportUpdate {
    if (update === null) return false
    switch (update.phase) {
        case 'started':
        case 'processing':
        case 'finishing':
            return true
        case 'completed':
        case 'cancelled':
        case 'error':
            return false
        default:
            return assertUnreachable(update)
    }
}

/** What a running import shows: a spinner until the export reports a count, then that count. */
export function emailImportActivity(update: RunningEmailImportUpdate) {
    switch (update.phase) {
        case 'started':
            return {
                phase: update.phase,
                ring: 'spinning',
                percent: 0,
                label: 'Checking mail…',
                count: null,
            } as const
        case 'processing':
        case 'finishing': {
            const { current, total } = update
            return {
                phase: update.phase,
                ring: 'progress',
                // Multiplied first, so a count that divides evenly gives a whole percent
                percent: total === 0 ? 0 : (current * 100) / total,
                // After export, counts emails saved so far; it can wait on Bandcamp for a long time
                label: update.phase === 'processing' ? 'Importing emails' : 'Processing emails',
                count: `${current}/${total}`,
            } as const
        }
        default:
            return assertUnreachable(update)
    }
}

@Injectable({
    providedIn: 'root',
})
export class FeedService {
    private electronService = inject(ElectronService)
    private readonly manualStartFailures = new Subject<EmailImportProgressUpdate>()

    readonly emailImportProgress$ = this.electronService.isElectron
        ? this.electronService.api.emailImportProgress$
        : EMPTY

    /**
     * The latest update of the running or last import in this session. Held here, for the life of the
     * app, so a page that opens mid-import shows it at once rather than at the next update.
     */
    readonly emailImportUpdate = toSignal(merge(this.emailImportProgress$, this.manualStartFailures), {
        initialValue: null,
    })

    readonly delay = toSignal(
        (this.electronService.isElectron
            ? (this.electronService.api.emailImportDelay$ ?? EMPTY)
            : EMPTY
        ).pipe(
            switchMap(reason => {
                if (!reason) return of(null)
                const label = delayLabels[reason.phase]
                const until = reason.until
                const deadline =
                    until && until - Date.now() >= 120_000
                        ? new Date(until).toLocaleString(undefined, {
                              dateStyle: 'short',
                              timeStyle: 'short',
                          })
                        : null
                return until
                    ? timer(0, 1000).pipe(
                          map(() => {
                              const seconds = Math.ceil((until - Date.now()) / 1000)
                              return {
                                  id: reason.importId,
                                  label:
                                      seconds <= 0
                                          ? 'Checking availability'
                                          : seconds >= 120 && deadline
                                            ? label + ' · until ' + deadline
                                            : label + ' · ' + seconds + 's',
                              }
                          }),
                      )
                    : of({ id: reason.importId, label })
            }),
        ),
        { initialValue: null },
    )

    // The title bar and Apple Mail settings open the same inspection. Only the
    // latest attempt for this delay can leave an error at its initiating control.
    private readonly inspection = linkedSignal({
        source: computed(() => this.delay()?.id),
        computation: (): { control: symbol; failed: boolean } | null => null,
    })
    readonly failedControl = computed(() => {
        const attempt = this.inspection()
        return attempt?.failed ? attempt.control : null
    })
    async inspectImport(id: string, control: symbol) {
        const attempt = { control, failed: false }
        this.inspection.set(attempt)
        try {
            await this.electronService.api.inspectImport(id)
        } catch {
            if (this.inspection() === attempt) this.inspection.set({ control, failed: true })
        }
    }

    /** Resolves when the import settles. An `auto` request is a no-op unless the last import is stale. */
    async triggerEmailImport(trigger: EmailImportTrigger) {
        try {
            await this.electronService.api.triggerEmailImport({ trigger })
        } catch (error) {
            // Before the service starts, there is no progress event to report a failed manual request.
            if (trigger === 'manual') {
                this.manualStartFailures.next({
                    phase: 'error',
                    trigger,
                    errorMessage: 'Could not start the import. Please try again.',
                })
            }
            throw error
        }
    }
    cancelEmailImport() {
        this.electronService.api.cancelEmailImport()
    }

    async loadFeed(index: number, count: number, excludedIds: string[] = []): Promise<HydratedFeedItem[]> {
        const result = await this.electronService.api.loadFeed({
            index,
            count,
            excludedIds,
        })
        if (!Array.isArray(result)) {
            throw new UiSideException(result.message, result.userFacingMessage ?? USE_SAME_MESSAGE)
        }

        return result
    }

    /**
     * Loads releases that failed to load again, such as after Bandcamp's rate limit has passed. Releases
     * come back under the requested IDs, still carrying an `error` if they failed again.
     */
    async reloadFeedItems(ids: string[]): Promise<HydratedFeedItem[]> {
        const result = await this.electronService.api.reloadFeedItems({ ids })
        if (!Array.isArray(result)) {
            throw new UiSideException(result.message, result.userFacingMessage ?? USE_SAME_MESSAGE)
        }

        return result
    }

    /** Page previews for links on loaded releases, keyed by URL. URLs without a preview are absent. */
    loadLinkPreviews(urls: string[]): Promise<Record<string, ScrapedLinkMetadata>> {
        return this.electronService.api.loadLinkPreviews({ urls })
    }

    async hasFeed(): Promise<boolean> {
        const hasFeed = await this.electronService.api.hasFeed()

        return hasFeed
    }

    markFeedItemViewed(view: FeedItemView): Promise<void> {
        return this.electronService.api.markFeedItemViewed(view)
    }
}
