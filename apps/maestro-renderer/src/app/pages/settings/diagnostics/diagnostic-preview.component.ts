import { DatePipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, computed, inject, resource, signal } from '@angular/core'
import { HlmAlertImports } from '@spartan-ng/helm/alert'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCard } from '@spartan-ng/helm/card'
import { HlmInput } from '@spartan-ng/helm/input'
import { HlmSpinner } from '@spartan-ng/helm/spinner'
import { HlmSwitch } from '@spartan-ng/helm/switch'
import { HlmTooltip } from '@spartan-ng/helm/tooltip'
import { createRendererLogger } from '../../../core/logging/logger'
import { ElectronService } from '../../../core/services/electron/electron.service'
import { IconComponent } from '../../../shared/components/icon/icon.component'
import { DiagnosticTableComponent } from './diagnostic-table.component'

const log = createRendererLogger('diagnostics')

@Component({
    selector: 'app-diagnostic-preview',
    imports: [
        DatePipe,
        DiagnosticTableComponent,
        HlmAlertImports,
        HlmButton,
        HlmCard,
        HlmInput,
        HlmSpinner,
        HlmSwitch,
        HlmTooltip,
        IconComponent,
    ],
    templateUrl: './diagnostic-preview.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'flex flex-col pt-5' },
})
export class DiagnosticPreviewComponent {
    private readonly electron = inject(ElectronService)
    readonly preview = resource({
        loader: async () => {
            try {
                const entries = await this.electron.getDiagnosticsPreview()
                log.info('diagnostics.preview.refreshed', { entryCount: entries.length })
                return { entries, loadedAt: new Date() }
            } catch (error) {
                log.error('diagnostics.preview.failed', error)
                throw error
            }
        },
    })
    readonly query = signal('')
    readonly problemsOnly = signal(false)
    readonly entries = computed(() => (this.preview.hasValue() ? this.preview.value().entries : []))
    readonly errors = computed(() => this.entries().filter(entry => entry.level === 'error').length)
    readonly warnings = computed(() => this.entries().filter(entry => entry.level === 'warn').length)
    readonly filtered = computed(() => {
        const query = this.query().trim().toLowerCase()
        const problemsOnly = this.problemsOnly()
        return this.entries().filter(entry => {
            if (problemsOnly && entry.level !== 'warn' && entry.level !== 'error') return false
            if (!query) return true
            const values = [
                entry.event,
                entry.scope,
                entry.source,
                entry.level,
                ...Object.entries(entry.fields).flat(),
            ]
            return values.some(value => String(value).toLowerCase().includes(query))
        })
    })
}
