import { DecimalPipe, KeyValuePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core'
import type { ImportSummary, ReleaseDecision } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'

@Component({
    selector: 'app-import-summary',
    imports: [DecimalPipe, KeyValuePipe, HlmButton],
    templateUrl: './import-summary.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'grid gap-3 p-4 pt-0 type-body-sm' },
})
export class ImportSummaryComponent {
    readonly row = input.required<ImportSummary>()
    readonly decisions = input.required<ReleaseDecision[]>()
    readonly current = input.required<boolean>()
    readonly logs = output<void>()
    readonly requests = output<void>()
}
