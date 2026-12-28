import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core'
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
                hlmBtn
                size="sm"
                variant="ghost"
                class="import-delay | max-w-full text-content-warning [-webkit-app-region:no-drag]"
                (click)="inspect(delay.id)"
                [attr.aria-label]="delay.label + ' · Open import in Diagnostics'"
            >
                <span class="truncate">{{ delay.label }}</span> · Details
            </button>
            @if (unavailable()) {
                <span role="alert" class="text-content-danger">Could not open Diagnostics.</span>
            }
        }
    `,
})
export class ImportDelayComponent {
    readonly feed = inject(FeedService)
    readonly unavailable = signal(false)
    async inspect(id: string) {
        this.unavailable.set(false)
        try {
            await this.feed.inspectImport(id)
        } catch {
            this.unavailable.set(true)
        }
    }
}
