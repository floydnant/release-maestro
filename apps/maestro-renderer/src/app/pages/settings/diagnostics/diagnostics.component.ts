import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { ElectronService } from '../../../core/services/electron/electron.service'
import { createRendererLogger } from '../../../core/logging/logger'
import { DiagnosticPreviewComponent } from './diagnostic-preview.component'

const log = createRendererLogger('diagnostics')

@Component({
    selector: 'app-diagnostics',
    imports: [HlmButton, DiagnosticPreviewComponent],
    templateUrl: './diagnostics.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block' },
})
export class DiagnosticsComponent {
    private readonly electron = inject(ElectronService)
    readonly isElectron = this.electron.isElectron
    readonly busy = signal(false)
    readonly error = signal<string | null>(null)
    readonly savedPath = signal<string | null>(null)

    async openFolder(): Promise<void> {
        this.error.set(null)
        try {
            await this.electron.openDiagnosticsFolder()
        } catch (error) {
            log.error('diagnostics.open-folder.failed', error)
            this.error.set('Could not open the log folder.')
        }
    }

    async export(): Promise<void> {
        if (this.busy()) return
        this.busy.set(true)
        this.error.set(null)
        this.savedPath.set(null)
        try {
            this.savedPath.set(await this.electron.exportDiagnostics())
        } catch (error) {
            log.error('diagnostics.export.failed', error)
            this.error.set('Could not export the diagnostics. Try another location.')
        } finally {
            this.busy.set(false)
        }
    }
}
