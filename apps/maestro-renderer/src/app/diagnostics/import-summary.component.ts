import { DecimalPipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core'
import {
    delayLabels,
    type ImportSummary,
    type ReleaseDecision,
    type ImportPhase,
} from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCollapsibleImports } from '@spartan-ng/helm/collapsible'
import { HlmTableImports } from '@spartan-ng/helm/table'
import { IconComponent } from '../shared/components/icon/icon.component'
import { MetricGroupComponent } from './metric-group.component'

@Component({
    selector: 'app-import-summary',
    imports: [
        DecimalPipe,
        HlmButton,
        HlmCollapsibleImports,
        HlmTableImports,
        IconComponent,
        MetricGroupComponent,
    ],
    templateUrl: './import-summary.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: {
        class: 'grid grid-cols-1 gap-4 p-4 pt-0 type-body-sm motion-safe:animate-in motion-safe:fade-in duration-fast',
    },
})
export class ImportSummaryComponent {
    readonly phases = Object.keys(delayLabels) as ImportPhase[]
    readonly columns = ['Email', 'Lookup', 'Decision', 'Item ID', 'Hydration']
    readonly row = input.required<ImportSummary>()
    readonly decisions = input.required<ReleaseDecision[]>()
    readonly current = input.required<boolean>()
    readonly report = output<void>()
    readonly logs = output<void>()
    readonly requests = output<void>()
}
