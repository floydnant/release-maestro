import { DatePipe } from '@angular/common'
import {
    afterNextRender,
    ChangeDetectionStrategy,
    Component,
    inject,
    Injector,
    input,
    signal,
} from '@angular/core'
import { DiagnosticPreviewEntry } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCollapsibleImports } from '@spartan-ng/helm/collapsible'
import { HlmTableImports } from '@spartan-ng/helm/table'
import { HlmOverflowTooltip } from '@spartan-ng/helm/tooltip'
import { IconComponent } from '../../../shared/components/icon/icon.component'
import { DiagnosticDetailsComponent } from './diagnostic-details.component'

@Component({
    selector: 'app-diagnostic-table',
    imports: [
        DatePipe,
        DiagnosticDetailsComponent,
        HlmButton,
        HlmCollapsibleImports,
        HlmTableImports,
        HlmOverflowTooltip,
        IconComponent,
    ],
    templateUrl: './diagnostic-table.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticTableComponent {
    private readonly injector = inject(Injector)
    readonly entries = input.required<DiagnosticPreviewEntry[]>()
    readonly expanded = signal<DiagnosticPreviewEntry | null>(null)

    toggle(entry: DiagnosticPreviewEntry, open: boolean, row: HTMLTableSectionElement): void {
        this.expanded.set(open ? entry : null)
        if (open) {
            // Keep the summary and the start of its details together, even on the last row.
            afterNextRender(() => row.scrollIntoView({ block: 'nearest' }), { injector: this.injector })
        }
    }
}
