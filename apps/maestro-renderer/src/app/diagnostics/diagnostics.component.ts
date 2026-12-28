import {
    ChangeDetectionStrategy,
    Component,
    ErrorHandler,
    computed,
    signal,
    viewChild,
    ElementRef,
    effect,
    afterNextRender,
    inject,
    Injector,
    provideZoneChangeDetection,
    type ApplicationConfig,
} from '@angular/core'
import { toSignal } from '@angular/core/rxjs-interop'
import { ReportsComponent, ReportSave } from './reports.component'
import type { ImportSummary } from '@release-maestro/core'
import { Subject } from 'rxjs'
import { HlmButton } from '@spartan-ng/helm/button'
import { rendererErrors } from '../core/logging/logging-error-handler'
import { empty, followViewer } from './viewer-state'
import { BandcampComponent } from './bandcamp.component'
import { OverviewComponent } from './overview.component'
import { DiagnosticTableComponent } from './diagnostic-table.component'

export const viewerConfig: ApplicationConfig = {
    providers: [
        provideZoneChangeDetection({ eventCoalescing: true }),
        { provide: ErrorHandler, useValue: rendererErrors },
    ],
}
const sections = ['Overview', 'Bandcamp', 'Logs', 'Reports'] as const
type Section = (typeof sections)[number]
function lastSection(): Section {
    try {
        return sections.find(s => s === localStorage.getItem('diagnostics-section')) ?? 'Overview'
    } catch {
        return 'Overview'
    }
}
@Component({
    selector: 'app-root',
    providers: [ReportSave],
    imports: [HlmButton, OverviewComponent, DiagnosticTableComponent, BandcampComponent, ReportsComponent],
    templateUrl: './diagnostics.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'flex h-full flex-col', '(document:keydown)': 'shortcut($event)' },
})
export class DiagnosticsComponent {
    private readonly injector = inject(Injector)
    private readonly navigation = viewChild.required<ElementRef<HTMLElement>>('navigation')
    private readonly retryButton = viewChild<ElementRef<HTMLButtonElement>>('retryButton')
    readonly target = signal<{ id: string } | null>(null)
    constructor() {
        // Unavailable reads retain the previous snapshot, including its command.
        const snapshot = computed(() => this.state().snapshot)
        effect(() => {
            const id = snapshot()?.focusImport
            if (id) {
                this.target.set({ id })
                this.show('Bandcamp')
            }
        })
        effect(() => {
            const retry = this.retryButton()?.nativeElement
            if (!this.state().unavailable && retry && retry === document.activeElement)
                this.navigation().nativeElement.querySelector<HTMLElement>('[aria-current]')?.focus()
        })
    }
    readonly writer = inject(ReportSave)
    dismissSave() {
        this.writer.status.set('')
        this.navigation().nativeElement.querySelector<HTMLElement>('[aria-current]')?.focus()
    }
    readonly reportTarget = signal<ImportSummary | null>(null)
    report(row: ImportSummary) {
        this.reportTarget.set(row)
        this.show('Reports')
    }
    readonly sections = sections
    readonly section = signal(lastSection())
    readonly retry = new Subject<void>()
    readonly state = toSignal(followViewer(window.diagnostics, this.retry), { initialValue: empty })
    readonly pinned = computed(() => !!this.state().snapshot?.pinned)
    readonly pinError = signal(false)
    readonly logs = viewChild(DiagnosticTableComponent)
    readonly scope = signal<{ operation: string; session: string; query?: string }>({
        operation: '',
        session: '',
    })
    show(section: Section) {
        if (section !== 'Reports') this.reportTarget.set(null)
        if (section !== 'Bandcamp') this.target.set(null)
        if (section !== 'Logs') this.scope.set({ operation: '', session: '' })
        this.section.set(section)
        try {
            localStorage.setItem('diagnostics-section', section)
        } catch {
            /* Current selection remains usable. */
        }
    }
    inspect(scope: { operation: string; session: string; query?: string }) {
        this.scope.set(scope)
        this.find()
    }
    private find() {
        this.show('Logs')
        afterNextRender(() => this.logs()?.find(), { injector: this.injector })
    }
    shortcut(event: KeyboardEvent) {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
            event.preventDefault()
            this.find()
        }
    }
    async pin() {
        this.pinError.set(false)
        try {
            await window.diagnostics?.pin(!this.pinned())
        } catch {
            this.pinError.set(true)
        }
    }
}
