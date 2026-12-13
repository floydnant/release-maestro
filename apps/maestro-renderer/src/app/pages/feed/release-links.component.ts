import { ChangeDetectionStrategy, Component, input } from '@angular/core'
import { ScrapedLinkMetadata } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmTooltip } from '@spartan-ng/helm/tooltip'

/**
 * The links from a release's notification. Each shows its preview's title and favicon once loaded,
 * and its URL until then; the tooltip always names the URL.
 */
@Component({
    selector: 'app-release-links',
    imports: [HlmButton, HlmTooltip],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block' },
    template: `
        <ul class="links | flex flex-wrap gap-1 type-body-sm">
            @for (url of links(); track $index) {
                @let preview = previews()[url];
                @let linkTitle = preview?.title || url;
                @let favicon = preview?.favicon;
                <li class="flex w-full">
                    <ng-template #linkTemplate>
                        <div class="type-body-sm">
                            {{ linkTitle }}

                            <p class="mt-0.5 type-body-xs text-content-secondary">
                                {{ url }}
                            </p>
                        </div>
                    </ng-template>
                    <a
                        hlmBtn
                        variant="muted"
                        [href]="url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="max-w-full justify-start gap-1.5 px-2 type-body-sm hover:text-content-primary"
                        [hlmTooltip]="linkTemplate"
                    >
                        @if (favicon) {
                            <img
                                class="favicon |"
                                [src]="favicon"
                                alt="Favicon for {{ linkTitle }}"
                                width="16"
                                height="16"
                            />
                        } @else {
                            <!-- Holds the favicon's place while the preview loads -->
                            <span class="favicon-placeholder | size-4 shrink-0"></span>
                        }

                        <span class="inline-block truncate">{{ linkTitle }}</span>
                    </a>
                </li>
            }
        </ul>
    `,
})
export class ReleaseLinksComponent {
    readonly links = input.required<string[]>()
    /** Previews loaded so far, by URL; the feed loads them once for every release. */
    readonly previews = input.required<Record<string, ScrapedLinkMetadata>>()
}
