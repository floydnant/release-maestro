import {
    ChangeDetectionStrategy,
    Component,
    inject,
    signal,
    input,
    effect,
    ElementRef,
    viewChild,
} from '@angular/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { FeedService } from './core/services/feed.service'

@Component({
    selector: 'app-import-delay',
    changeDetection: ChangeDetectionStrategy.OnPush,
    imports: [HlmButton],
    host: { class: 'min-w-0 self-center' },
    template: `
        @if (feed.delay?.(); as delay) {
            <button
                #details
                hlmBtn
                size="sm"
                variant="ghost"
                class="import-delay | max-w-full text-content-warning [-webkit-app-region:no-drag]"
                (click)="inspect(delay.id)"
                [attr.aria-label]="delay.label + ' · Open import in Diagnostics'"
            >
                <span class="truncate">{{ delay.label }}</span> · Details
            </button>
            @if (failedImport() === delay.id) {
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
    readonly failedImport = signal<string | null>(null)
    private attempt = 0
    async inspect(id: string) {
        const attempt = ++this.attempt
        this.failedImport.set(null)
        try {
            await this.feed.inspectImport(id)
        } catch {
            if (attempt === this.attempt && this.feed.delay()?.id === id) this.failedImport.set(id)
        }
    }
}
