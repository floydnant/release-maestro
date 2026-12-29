import { DatePipe, DecimalPipe } from '@angular/common'
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    computed,
    effect,
    inject,
    Injector,
    input,
    signal,
    ElementRef,
    viewChildren,
} from '@angular/core'
import type { TrafficInterval } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'

const hour = 3600000
export function buckets(points: TrafficInterval[], now: number, daily: boolean) {
    const size = daily ? 24 * hour : hour
    const length = daily ? 30 : 24
    const start = (Math.floor(now / size) - length + 1) * size
    const rows = Array.from({ length }, (_, i) => ({
        start: start + i * size,
        feed: 0,
        import: 0,
        preview: 0,
        starts: 0,
        limited: 0,
    }))
    for (const point of points) {
        const row = rows[Math.floor((point.start - start) / size)]
        if (!row) continue
        row[point.purpose] += point.starts
        row.starts += point.starts
        row.limited += point.rateLimited
    }
    const peak = Math.max(1, ...rows.map(row => row.starts))
    // A UTC day and its first hour share a start, but are different intervals.
    return rows.map(row => ({ ...row, key: size + '/' + row.start, percent: (100 * row.starts) / peak }))
}
@Component({
    selector: 'app-traffic-chart',
    imports: [HlmButton, DatePipe, DecimalPipe],
    templateUrl: './traffic-chart.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'grid gap-3' },
})
export class TrafficChartComponent {
    readonly points = input.required<TrafficInterval[]>()
    readonly now = input.required<number>()
    readonly periods = [
        { daily: false, label: '24 hours' },
        { daily: true, label: '30 days' },
    ]
    readonly daily = signal(false)
    readonly rows = computed(() => buckets(this.points(), this.now(), this.daily()))
    readonly peak = computed(() => Math.max(0, ...this.rows().map(row => row.starts)))
    private readonly bars = viewChildren<ElementRef<HTMLButtonElement>>('bar')
    private readonly injector = inject(Injector)
    constructor() {
        // A range change or clock tick can retire the interval that just received focus.
        effect(() => {
            if (this.selection() === this.selected()?.key) return
            const focused = document.activeElement
            if (!this.bars().some(bar => bar.nativeElement === focused)) return
            afterNextRender(
                () => {
                    if (!focused?.isConnected && document.activeElement === document.body)
                        this.bars().at(-1)?.nativeElement.focus()
                },
                { injector: this.injector },
            )
        })
    }
    navigate(event: KeyboardEvent, index: number) {
        const last = this.bars().length - 1
        switch (event.key) {
            case 'ArrowLeft':
                index = Math.max(index - 1, 0)
                break
            case 'ArrowRight':
                index = Math.min(index + 1, last)
                break
            case 'Home':
                index = 0
                break
            case 'End':
                index = last
                break
            default:
                return
        }
        event.preventDefault()
        this.bars()[index]?.nativeElement.focus()
    }
    readonly selection = signal<string | null>(null)
    readonly selected = computed(
        () => this.rows().find(row => row.key === this.selection()) ?? this.rows().at(-1),
    )
}
