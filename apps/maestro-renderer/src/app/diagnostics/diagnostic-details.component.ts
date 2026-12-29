import { DatePipe, KeyValuePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, linkedSignal, output } from '@angular/core'
import { DiagnosticRecord } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { IconComponent } from '../shared/components/icon/icon.component'

@Component({
    selector: 'app-diagnostic-details',
    imports: [DatePipe, KeyValuePipe, HlmButton, IconComponent],
    templateUrl: './diagnostic-details.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticDetailsComponent {
    readonly dismiss = output<void>()
    readonly entry = input.required<DiagnosticRecord>()
    readonly copyStatus = linkedSignal({
        source: this.entry,
        computation: (): 'idle' | 'failed' | 'copied' => 'idle',
    })

    async copy(): Promise<void> {
        const entry = this.entry()
        this.copyStatus.set('idle')
        try {
            if (!window.diagnostics) throw new Error('Diagnostics unavailable')
            await window.diagnostics.copyEvent(entry)
            if (entry === this.entry()) this.copyStatus.set('copied')
        } catch {
            if (entry === this.entry()) this.copyStatus.set('failed')
        }
    }
}
