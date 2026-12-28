import { DatePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core'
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
    return rows.map(row => ({ ...row, percent: (100 * row.starts) / peak }))
}
@Component({
    selector: 'app-traffic-chart',
    imports: [HlmButton, DatePipe],
    templateUrl: './traffic-chart.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'grid gap-3' },
})
export class TrafficChartComponent {
    readonly points = input.required<TrafficInterval[]>()
    readonly now = input.required<number>()
    readonly daily = signal(false)
    readonly rows = computed(() => buckets(this.points(), this.now(), this.daily()))
    readonly time = signal<number | null>(null)
    readonly selected = computed(
        () => this.rows().find(row => row.start === this.time()) ?? this.rows().at(-1),
    )
}
