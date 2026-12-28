import { DatePipe, KeyValuePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, linkedSignal } from '@angular/core'
import { DiagnosticRecord } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'

@Component({
    selector: 'app-diagnostic-details',
    imports: [DatePipe, KeyValuePipe, HlmButton],
    templateUrl: './diagnostic-details.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticDetailsComponent {
    readonly entry = input.required<DiagnosticRecord>()
    readonly copyStatus = linkedSignal({ source: this.entry, computation: () => '' as string })

    async copy(): Promise<void> {
        const entry = this.entry()
        this.copyStatus.set('')
        try {
            if (!window.diagnostics) throw new Error('Diagnostics unavailable')
            await window.diagnostics.copyEvent(entry)
            if (entry === this.entry()) this.copyStatus.set('Copied')
        } catch {
            if (entry === this.entry()) this.copyStatus.set('Could not copy. Select the text instead.')
        }
    }
}
