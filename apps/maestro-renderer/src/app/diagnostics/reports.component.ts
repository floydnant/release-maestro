import { DatePipe, DecimalPipe } from '@angular/common'
import {
    Component,
    ChangeDetectionStrategy,
    computed,
    input,
    signal,
    linkedSignal,
    viewChild,
    ElementRef,
    afterNextRender,
    inject,
    Injector,
    DestroyRef,
} from '@angular/core'
import type { ImportSummary, ReportSelection, ReportPreview, SaveOutcome } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmInput } from '@spartan-ng/helm/input'
import { HlmTextarea } from '@spartan-ng/helm/textarea'

const choices = {
    session: 'Current session',
    import: 'One import',
    range: 'Time range',
    all: 'All available',
}
type Choice = ReportSelection['scope']['type']
const outcomes: Record<SaveOutcome, string> = {
    saved: 'Report saved locally.',
    cancelled: 'Save cancelled. Your preview is unchanged.',
    unavailable: 'This preview has expired. Return to the selection to prepare a new one.',
    failed: 'Could not save. Choose a writable .jsonl file outside app folders.',
}
@Component({
    selector: 'app-reports',
    templateUrl: './reports.component.html',
    imports: [HlmButton, HlmInput, HlmTextarea, DatePipe, DecimalPipe],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'min-h-0 flex-1 overflow-y-auto' },
})
export class ReportsComponent {
    readonly target = input.required<ImportSummary | null>()
    readonly choices = choices
    readonly types: Choice[] = ['session', 'import', 'range', 'all']
    readonly type = linkedSignal<Choice>(() => (this.target() ? 'import' : 'session'))
    readonly selected = linkedSignal(() => this.target())
    readonly imports = signal<ImportSummary[] | null>(null)
    readonly offset = signal(0)
    readonly from = signal('')
    readonly until = signal('')
    readonly detail = signal(false)
    readonly preview = signal<ReportPreview | null>(null)
    readonly page = signal('')
    readonly index = signal(0)
    readonly busy = signal('')
    readonly message = signal('')
    readonly scope = computed<ReportSelection['scope'] | null>(() => {
        const type = this.type()
        if (type === 'range') {
            const from = Date.parse(this.from())
            const until = Date.parse(this.until())
            return from >= 0 && until > from ? { type, from, until } : null
        }
        if (type === 'import') {
            const importId = this.selected()?.importId
            return importId ? { type, importId } : null
        }
        return { type }
    })
    private readonly api = window.diagnostics
    private readonly injector = inject(Injector)
    private readonly destroy = inject(DestroyRef)
    private readonly title = viewChild.required<ElementRef<HTMLElement>>('title')
    private readonly text = viewChild<ElementRef<HTMLTextAreaElement>>('text')
    private readonly saveButton = viewChild<ElementRef<HTMLButtonElement>>('saveButton')
    constructor() {
        afterNextRender(() => {
            if (this.target()) this.title().nativeElement.focus()
        })
        this.destroy.onDestroy(() => this.discard(this.preview()))
    }
    private discard(report: ReportPreview | null) {
        if (report) void this.api?.discardReport(report.id).catch(() => undefined)
    }
    edit() {
        this.discard(this.preview())
        this.preview.set(null)
        this.page.set('')
        this.message.set('')
        afterNextRender(() => this.title().nativeElement.focus(), { injector: this.injector })
    }
    async choose(type: Choice) {
        if (this.busy()) return
        this.type.set(type)
        this.message.set('')
        if (type !== 'import' || this.imports() || !this.api) return
        this.busy.set('Reading import history…')
        try {
            const view = await this.api.traffic(null)
            const history =
                view.data?.history.filter((r): r is ImportSummary => r.kind === 'import').reverse() ?? []
            if (view.active) history.unshift(view.active)
            this.imports.set(history)
        } catch {
            this.message.set('Could not read history. Select One import to try again.')
        } finally {
            this.busy.set('')
        }
    }
    async prepare() {
        const scope = this.scope()
        if (!scope || this.busy() || !this.api) return
        this.busy.set('Preparing a local preview…')
        this.message.set('')
        try {
            const report = await this.api.prepareReport({ scope, includeRequests: this.detail() })
            if (this.destroy.destroyed) {
                this.discard(report)
                return
            }
            this.index.set(0)
            this.page.set(report.first)
            this.preview.set(report)
            afterNextRender(() => this.title().nativeElement.focus(), { injector: this.injector })
        } catch {
            this.message.set(
                'Could not prepare this selection. Check that the import is still available and try again.',
            )
        } finally {
            this.busy.set('')
        }
    }
    async turn(index: number) {
        const report = this.preview()
        if (!report || !this.api || this.busy() || index < 0 || index >= report.pages) return
        this.message.set('')
        this.busy.set('Reading preview…')
        try {
            this.page.set(await this.api.reportPage({ id: report.id, index }))
            if (this.destroy.destroyed) return
            this.index.set(index)
            afterNextRender(
                () => {
                    const box = this.text()?.nativeElement
                    if (box) {
                        box.focus()
                        box.setSelectionRange(0, 0)
                        box.scrollTop = 0
                    }
                },
                { injector: this.injector },
            )
        } catch {
            this.message.set('This page is unavailable. Prepare a new preview.')
        } finally {
            this.busy.set('')
        }
    }
    async save() {
        const report = this.preview()
        if (!report || !this.api || this.busy()) return
        this.busy.set('Saving report…')
        this.message.set('')
        try {
            this.message.set(outcomes[await this.api.saveReport(report.id)])
        } catch {
            this.message.set(outcomes.failed)
        } finally {
            this.busy.set('')
            if (!this.destroy.destroyed)
                afterNextRender(() => this.saveButton()?.nativeElement.focus(), { injector: this.injector })
        }
    }
}
