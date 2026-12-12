import { DatePipe, KeyValuePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, inject, resource } from '@angular/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCard } from '@spartan-ng/helm/card'
import { ElectronService } from '../../../core/services/electron/electron.service'
import { createRendererLogger } from '../../../core/logging/logger'

const log = createRendererLogger('diagnostics')

@Component({
    selector: 'app-diagnostic-preview',
    imports: [DatePipe, KeyValuePipe, HlmButton, HlmCard],
    templateUrl: './diagnostic-preview.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block' },
})
export class DiagnosticPreviewComponent {
    private readonly electron = inject(ElectronService)
    readonly preview = resource({
        defaultValue: [],
        loader: async () => {
            try {
                const entries = await this.electron.getDiagnosticsPreview()
                log.info('diagnostics.preview.refreshed', { entryCount: entries.length })
                return entries
            } catch (error) {
                log.error('diagnostics.preview.failed', error)
                throw error
            }
        },
    })
}
