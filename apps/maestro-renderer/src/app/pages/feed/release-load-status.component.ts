import { DatePipe, NgTemplateOutlet } from '@angular/common'
import {
    afterRenderEffect,
    ChangeDetectionStrategy,
    Component,
    ElementRef,
    input,
    output,
    viewChild,
} from '@angular/core'
import { HydratedFeedItem } from '@release-maestro/core'
import { HlmButtonImports } from '@spartan-ng/helm/button'
import { IconComponent } from '../../shared/components/icon/icon.component'
import { ProgressRingComponent } from '../../shared/components/progress-ring/progress-ring.component'
import { ReleaseRecovery } from './feed-state'

/**
 * Why a release could not load and how it gets back. A rate limit (an error with `retryAt`) is
 * temporary, so it reads as a calm note; any other error is shown as a failure with Retry.
 */
@Component({
    selector: 'app-release-load-status',
    imports: [DatePipe, NgTemplateOutlet, HlmButtonImports, IconComponent, ProgressRingComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block' },
    template: `
        <ng-template #progress>
            <app-progress-ring
                mode="spinning"
                [diameter]="16"
                [strokeWidth]="2"
                color="content.secondary"
                bgColor="transparent"
            ></app-progress-ring>
        </ng-template>
        <!-- Takes focus when a retry comes back rate-limited and Retry leaves. -->
        <div
            #status
            tabindex="-1"
            [class]="
                error().retryAt != null
                    ? 'rate-limit | mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 type-body-sm text-content-muted'
                    : 'error | mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1'
            "
            [attr.aria-busy]="recovery() === 'reloading'"
        >
            @if (error().retryAt != null) {
                @switch (recovery()) {
                    @case ('scheduled') {
                        <p>
                            Bandcamp asked us to slow down. This release loads again at
                            {{ error().retryAt | date: 'shortTime' }}.
                        </p>
                    }
                    @case ('when-in-view') {
                        <p>
                            Bandcamp asked us to slow down. This release loads again when it comes into view.
                        </p>
                    }
                    @case ('manual') {
                        <p>Bandcamp asked us to slow down.</p>
                    }
                }
            } @else {
                <p class="text-content-danger">
                    <app-icon
                        name="error"
                        color="content.danger"
                        size="1.3rem"
                        class="translate-y-[3px]"
                    ></app-icon>
                </p>
                <p class="type-label-md text-content-danger">
                    {{ error().message || 'Error loading feed item' }}
                </p>
            }
            @if (recovery() === 'reloading') {
                <p class="flex items-center gap-1.5 type-body-sm text-content-muted">
                    <ng-container [ngTemplateOutlet]="progress"></ng-container>
                    {{ error().retryAt != null ? 'Loading this release again' : 'Retrying' }}
                </p>
            }
            @if (recovery() === 'manual' || recovery() === 'reloading') {
                <!-- Keep the control mounted and focusable while busy, so a failed attempt keeps focus. -->
                <button
                    hlmBtn
                    variant="ghost"
                    size="xs"
                    type="button"
                    class="release-retry | aria-disabled:text-content-muted"
                    [attr.aria-label]="'Retry loading ' + releaseName()"
                    [attr.aria-disabled]="recovery() === 'reloading'"
                    (click)="recovery() !== 'reloading' && startRetry()"
                >
                    Retry
                </button>
            }
        </div>
    `,
})
export class ReleaseLoadStatusComponent {
    readonly error = input.required<NonNullable<HydratedFeedItem['error']>>()
    readonly recovery = input.required<ReleaseRecovery>()
    /** Names the release in the Retry button's accessible name. */
    readonly releaseName = input.required<string>()
    readonly retry = output()

    private readonly status = viewChild.required<ElementRef<HTMLElement>>('status')
    /** Retry was used and focus has not moved on since. */
    private retryWasUsed = false

    constructor() {
        // A retry that comes back rate-limited swaps Retry for the scheduled note. Hand focus to the
        // note rather than lose it to the page.
        afterRenderEffect(() => {
            const recovery = this.recovery()
            if (recovery === 'reloading' || !this.retryWasUsed) return
            this.retryWasUsed = false
            const focused = document.activeElement
            if (recovery !== 'manual' && (focused === null || focused === document.body))
                this.status().nativeElement.focus()
        })
    }

    protected startRetry(): void {
        this.retryWasUsed = true
        this.retry.emit()
    }
}
