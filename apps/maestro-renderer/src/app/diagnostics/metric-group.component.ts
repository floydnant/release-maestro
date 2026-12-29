import { DecimalPipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input } from '@angular/core'

/** One column of counts. Keep labels and values paired even when a label wraps. */
@Component({
    selector: 'app-metric-group',
    imports: [DecimalPipe],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <h3 class="mb-2 type-label-md">{{ title() }}</h3>
        <dl class="grid gap-1.5 type-body-sm">
            @for (metric of metrics(); track metric[0]) {
                <div class="flex items-baseline justify-between gap-2">
                    <dt class="text-content-secondary">{{ metric[0] }}</dt>
                    <dd class="tabular-nums" [class.text-content-secondary]="metric[1] === 0">
                        {{ (metric[1] | number: '1.0-1') ?? '—' }}
                    </dd>
                </div>
            }
        </dl>
    `,
})
export class MetricGroupComponent {
    readonly title = input.required<string>()
    readonly metrics = input.required<readonly [string, number | null][]>()
}
