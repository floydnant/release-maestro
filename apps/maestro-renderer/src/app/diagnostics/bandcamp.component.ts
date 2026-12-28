import { DatePipe, DecimalPipe } from '@angular/common'
import {
    ChangeDetectionStrategy,
    effect,
    afterNextRender,
    inject,
    Injector,
    viewChild,
    ElementRef,
    Component,
    computed,
    input,
    linkedSignal,
    output,
    signal,
} from '@angular/core'
import { toObservable, toSignal } from '@angular/core/rxjs-interop'
import {
    delayLabels,
    type BandcampView,
    type ImportSummary,
    type TrafficInterval,
    type ViewerApi,
    type RecentRequest,
} from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmInput } from '@spartan-ng/helm/input'
import {
    NEVER,
    expand,
    filter,
    map,
    of,
    race,
    scan,
    startWith,
    Subject,
    switchMap,
    take,
    timer,
    type Observable,
} from 'rxjs'
import { ImportSummaryComponent } from './import-summary.component'
import { TrafficChartComponent } from './traffic-chart.component'

const tabs = ['Gate', 'Traffic', 'Imports', 'Requests'] as const
type Tab = (typeof tabs)[number]
export function mergeTraffic(last: BandcampView, current: BandcampView): BandcampView {
    const { data } = current
    if (!data) return { ...current, data: last.data }
    if (!data.updateIntervals || !last.data) return current
    const history = last.data.history.map(row => {
        if (row.kind === 'import') return row
        return (
            data.history.find(
                update =>
                    update.kind === 'traffic' &&
                    update.start === row.start &&
                    update.purpose === row.purpose &&
                    update.sessionId === row.sessionId,
            ) ?? row
        )
    })
    return { ...current, data: { ...data, history } }
}
type Target = { id: string } | null
function observe(api: ViewerApi, targets: Observable<Target>) {
    const read = async (requested: Target, revision: number | null) => ({
        page: await api.traffic(revision).catch(() => null),
        requested,
    })
    // Start after Angular binds the initial target. A new navigation wakes the
    // poll immediately, but never overlaps a traffic read already in flight.
    return targets.pipe(
        take(1),
        switchMap(requested => read(requested, null)),
        expand(
            ({ page, requested }) =>
                race(
                    targets.pipe(filter(target => target !== requested)),
                    page ? timer(1000).pipe(map(() => requested)) : NEVER,
                ).pipe(
                    take(1),
                    switchMap(next => read(next, page?.revision ?? null)),
                ),
            1,
        ),
        scan((last, current) =>
            last.page && current.page ? { ...current, page: mergeTraffic(last.page, current.page) } : current,
        ),
    )
}
@Component({
    selector: 'app-bandcamp',
    imports: [HlmButton, HlmInput, DatePipe, DecimalPipe, ImportSummaryComponent, TrafficChartComponent],
    templateUrl: './bandcamp.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'min-h-0 flex-1 overflow-y-auto' },
})
export class BandcampComponent {
    readonly target = input.required<Target>()
    private readonly targets = toObservable(this.target)
    readonly session = input.required<string>()
    readonly inspect = output<{ session: string; operation: string; query?: string }>()
    readonly tabs = tabs
    readonly tab = linkedSignal<Tab>(() => (this.target() ? 'Imports' : 'Gate'))
    readonly pinned = linkedSignal(() => this.target())
    readonly selected = linkedSignal(() => this.pinned()?.id ?? '')
    readonly query = signal('')
    readonly limit = signal(30)
    readonly retry = new Subject<void>()
    // A delay can be inspected before the regular traffic poll has seen the import.
    // Wait for the response to this navigation before deciding it is unavailable.
    private readonly response = toSignal(
        this.retry.pipe(
            startWith(undefined),
            switchMap(() => (window.diagnostics ? observe(window.diagnostics, this.targets) : of(null))),
        ),
    )
    readonly state = computed(() => {
        const response = this.response()
        if (!response) return response
        return response.page && this.target() && response.requested !== this.target()
            ? undefined
            : response.page
    })
    more() {
        const first = this.limit()
        this.limit.set(first + 30)
        const tab = this.tab()
        afterNextRender(
            () => {
                if (this.tab() !== tab) return
                const row = this.host.nativeElement.querySelectorAll<HTMLElement>(
                    '[data-attempt], [data-import]',
                )[first]
                const destination =
                    row?.querySelector<HTMLElement>('button, [data-status]') ??
                    this.navigation().nativeElement.querySelector<HTMLElement>('[aria-current]')
                destination?.focus()
            },
            { injector: this.injector },
        )
    }
    private readonly retryButton = viewChild<ElementRef<HTMLButtonElement>>('retryButton')
    private readonly navigation = viewChild.required<ElementRef<HTMLElement>>('tabsNav')
    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)
    private readonly injector = inject(Injector)
    private focusAfterRender(tab: Tab) {
        afterNextRender(
            () => {
                if (this.tab() !== tab) return
                const host = this.host.nativeElement
                host.scrollTop = 0
                const destination =
                    host.querySelector<HTMLElement>(
                        tab === 'Requests' ? 'input[type=search]' : '[aria-expanded=true]',
                    ) ?? host.querySelector<HTMLElement>('h2')
                destination?.focus()
            },
            { injector: this.injector },
        )
    }
    constructor() {
        // Each explicit navigation, including a second click on the same import,
        // gets one focus transfer once data is available. Polls must leave focus alone.
        const loaded = computed(() => !!this.state())
        effect(() => {
            if (this.pinned() && loaded()) this.focusAfterRender('Imports')
        })
        effect(() => {
            const page = this.state()
            const focus = document.activeElement
            if (!(focus instanceof HTMLElement) || !this.host.nativeElement.contains(focus)) return
            const request = focus.closest<HTMLElement>('[data-attempt]')?.dataset['attempt']
            const report = focus.closest<HTMLElement>('[data-import]')?.dataset['import']
            if (
                (focus.hasAttribute('data-open-import') && !page?.delay) ||
                (request &&
                    !this.requests()
                        .slice(0, this.limit())
                        .some(row => String(row.id) === request)) ||
                (report &&
                    !this.imports()
                        .slice(0, this.limit())
                        .some(row => row.importId === report))
            )
                this.navigation().nativeElement.querySelector<HTMLElement>('[aria-current]')?.focus()
        })
        effect(() => {
            const retry = this.retryButton()?.nativeElement
            if (this.state() && retry && retry === document.activeElement)
                this.navigation().nativeElement.querySelector<HTMLElement>('[aria-current]')?.focus()
        })
    }
    readonly delayLabels = delayLabels
    readonly history = computed(() => this.state()?.data?.history ?? [])
    readonly intervals = computed(() =>
        this.history().filter((r): r is TrafficInterval => r.kind === 'traffic'),
    )
    readonly totals = computed(() => {
        const totals = {
            feed: 0,
            import: 0,
            preview: 0,
            starts: 0,
            admissions: 0,
            rateLimited: 0,
            cooldowns: 0,
            affected: 0,
            refused: 0,
            cacheHits: 0,
            afterAdmission: 0,
            retries: 0,
            redirects: 0,
            failed: 0,
            finished: 0,
            durationMs: 0,
        }
        for (const row of this.intervals()) {
            for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
                if (key === 'feed' || key === 'preview' || key === 'import') continue
                totals[key] += row[key]
            }
            totals[row.purpose] += row.starts
        }
        return totals
    })
    readonly imports = computed(() => {
        const selected = this.pinned()?.id
        const rows = this.history()
            .filter((r): r is ImportSummary => r.kind === 'import')
            .reverse()
        const active = this.state()?.active
        if (active) rows.unshift(active)
        const i = rows.findIndex(row => row.importId === selected)
        if (i > 0) rows.unshift(...rows.splice(i, 1))
        return rows
    })
    readonly missing = computed(
        () => !!this.selected() && !this.imports().some(r => r.importId === this.selected()),
    )
    openImport(id: string) {
        this.pinned.set({ id })
        this.show('Imports')
    }
    readonly decisions = computed(
        () => this.state()?.data?.decisions.filter(r => r.importId === this.selected()) ?? [],
    )
    readonly requests = computed(() => {
        const query = this.query().toLowerCase().trim()
        return (
            this.state()
                ?.data?.requests.filter(r => !query || JSON.stringify(r).toLowerCase().includes(query))
                .reverse() ?? []
        )
    })
    show(tab: Tab) {
        this.tab.set(tab)
        this.limit.set(30)
    }
    find(id: string) {
        this.query.set(id)
        this.show('Requests')
        this.focusAfterRender('Requests')
    }
    related(row: RecentRequest) {
        this.inspect.emit({
            session: this.session(),
            // 429 warnings identify the exact chain. Other failures belong to
            // the enclosing import or to the feed card that failed to hydrate.
            operation:
                row.status === 429
                    ? 'chain ' + row.chainId
                    : (row.importId ?? row.itemId ?? 'chain ' + row.chainId),
        })
    }
}
