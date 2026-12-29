import {
    ChangeDetectionStrategy,
    Component,
    inject,
    input,
    effect,
    ElementRef,
    viewChild,
} from '@angular/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmOverflowTooltip } from '@spartan-ng/helm/tooltip'
import { IconComponent } from './shared/components/icon/icon.component'
import { FeedService } from './core/services/feed.service'

@Component({
    selector: 'app-import-delay',
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [HlmButton, IconComponent, HlmOverflowTooltip],
    host: { class: 'min-w-0 self-center' },
    template: `
        @if (feed.delay?.(); as delay) {
            <button
                #details
                hlmBtn
                size="sm"
                variant="ghost"
                class="import-delay | max-w-full text-content-warning [-webkit-app-region:no-drag]"
                (click)="feed.inspectImport(delay.id, control)"
                [attr.aria-label]="delay.label + ' · Open import in Diagnostics'"
            >
                <span class="truncate tabular-nums" [hlmOverflowTooltip]="delay.label">{{
                    delay.label
                }}</span>
                <span class="ml-1 text-content-action">Details</span>
                <app-icon name="navigationForward" size="14" aria-hidden="true" />
            </button>
            @if (feed.failedControl() === control) {
                <span role="alert" class="text-content-danger">Could not open Diagnostics.</span>
            }
        }
    `,
})
export class ImportDelayComponent {
    readonly fallback = input.required<HTMLElement>()
    private readonly details = viewChild<ElementRef<HTMLButtonElement>>('details')
    constructor() {
        effect(() => {
            if (!this.feed.delay?.() && this.details()?.nativeElement === document.activeElement)
                this.fallback().focus({ preventScroll: true })
        })
    }
    readonly feed = inject(FeedService)
    readonly control = Symbol()
}
