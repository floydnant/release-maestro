import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    DestroyRef,
    ElementRef,
    inject,
    Injector,
    input,
    signal,
    viewChild,
} from '@angular/core'
import { HlmButton } from '@spartan-ng/helm/button'

/**
 * A band's bio, cut to a few lines of the label column. "more" shows the rest in place, and the
 * column scrolls to hold it.
 */
@Component({
    selector: 'app-band-bio',
    imports: [HlmButton],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block type-body-sm leading-snug' },
    template: `
        <!-- Angular sanitizes the scraped markup. The clamp only hides text visually, so tabbing
             to a link it hides shows the whole bio. -->
        <p
            #text
            class="band-bio | rounded-sm text-content-secondary outline-none select-text focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-inset"
            [class.line-clamp-4]="!expanded()"
            [attr.tabindex]="expanded() ? -1 : null"
            [innerHTML]="bio()"
            (focusin)="revealFocus($event)"
        ></p>
        @if (clamped() && !expanded()) {
            <button
                hlmBtn
                variant="link"
                type="button"
                class="bio-more | text-content-primary"
                [attr.aria-label]="'Read more about ' + bandName().trim()"
                (click)="showMore()"
            >
                more
            </button>
        }
    `,
})
export class BandBioComponent {
    /** The bio's markup, as scraped from Bandcamp. */
    readonly bio = input.required<string>()
    /** Names the band in the accessible name of "more". */
    readonly bandName = input.required<string>()

    protected readonly expanded = signal(false)
    /** Whether the clamp is cutting text off, measured in the browser. */
    protected readonly clamped = signal(false)
    private readonly text = viewChild.required<ElementRef<HTMLElement>>('text')
    private readonly injector = inject(Injector)

    constructor() {
        const destroyRef = inject(DestroyRef)
        // The clamp starts or stops cutting text only when the paragraph changes size: the bio
        // first laid out, fonts loading, or "more" lifting the clamp.
        afterNextRender(() => {
            const text = this.text().nativeElement
            const observer = new ResizeObserver(() => this.clamped.set(text.scrollHeight > text.clientHeight))
            observer.observe(text)
            destroyRef.onDestroy(() => observer.disconnect())
        })
    }

    /** "more" leaves with the click, so focus continues in the text it revealed. */
    protected showMore(): void {
        this.expanded.set(true)
        afterNextRender(() => this.text().nativeElement.focus({ preventScroll: true }), {
            injector: this.injector,
        })
    }

    /** Tabbing to a link in the bio shows all of it, then brings the link into the column's view. */
    protected revealFocus(event: FocusEvent): void {
        const link = event.target
        if (this.expanded() || !(link instanceof HTMLElement) || !link.matches(':focus-visible')) return
        this.expanded.set(true)
        afterNextRender(() => link.scrollIntoView({ block: 'nearest' }), { injector: this.injector })
    }
}
