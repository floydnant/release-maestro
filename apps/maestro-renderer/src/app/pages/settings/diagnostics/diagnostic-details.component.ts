import { DatePipe, KeyValuePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core'
import { DiagnosticPreviewEntry } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { IconComponent } from '../../../shared/components/icon/icon.component'

@Component({
    selector: 'app-diagnostic-details',
    imports: [DatePipe, KeyValuePipe, HlmButton, IconComponent],
    templateUrl: './diagnostic-details.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticDetailsComponent {
    readonly entry = input.required<DiagnosticPreviewEntry>()
    readonly copyStatus = signal('')

    async copy(): Promise<void> {
        this.copyStatus.set('')
        try {
            await navigator.clipboard.writeText(JSON.stringify(this.entry(), null, 2))
            this.copyStatus.set('Copied')
        } catch {
            this.copyStatus.set('Could not copy. Select the text instead.')
        }
    }
}
