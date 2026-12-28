import { DatePipe, DecimalPipe } from '@angular/common'
import {
    Injectable,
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
import { readTraffic } from './viewer-state'
import type {
    DiagnosticRecord,
    ImportSummary,
    ReportSelection,
    ReportPreview,
    SaveOutcome,
} from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmInput } from '@spartan-ng/helm/input'
import { HlmTextarea } from '@spartan-ng/helm/textarea'

const choices = {
    session: 'Current session',
    import: 'One import',
    range: 'Time range',
    all: 'All available',
}
type ImportChoice = Pick<ImportSummary, 'start' | 'importId'> & { summary?: ImportSummary }
type Choice = ReportSelection['scope']['type']
const outcomes: Record<SaveOutcome, string> = {
    saved: 'Report saved locally.',
    cancelled: 'Save cancelled.',
    unavailable: 'This preview has expired. Return to the selection to prepare a new one.',
    failed: 'Could not save. Choose a writable .jsonl file on a private local drive outside app folders.',
}
/** The owner outlives the Reports section. Switching to Logs during a slow
 * save must not cancel an approved write or hide its outcome. */
@Injectable()
export class ReportSave {
    readonly busy = signal(false)
    readonly status = signal('')
    async write(id: string) {
        const api = window.diagnostics
        if (this.busy() || !api) return
        this.busy.set(true)
        this.status.set('Saving report…')
        try {
            this.status.set(outcomes[await api.saveReport(id)])
        } catch {
            this.status.set(outcomes.failed)
        } finally {
            this.busy.set(false)
        }
    }
}

@Component({
    selector: 'app-reports',
    templateUrl: './reports.component.html',
    imports: [HlmButton, HlmInput, HlmTextarea, DatePipe, DecimalPipe],
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'min-h-0 flex-1 overflow-y-auto' },
})
export class ReportsComponent {
    readonly entries = input.required<DiagnosticRecord[]>()
    readonly target = input.required<ImportSummary | null>()
    readonly choices = choices
    readonly types: Choice[] = ['session', 'import', 'range', 'all']
    readonly type = linkedSignal<Choice>(() => (this.target() ? 'import' : 'session'))
    readonly selected = linkedSignal<ImportChoice | null>(() => this.target())
    readonly imports = signal<ImportChoice[] | null>(null)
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
    readonly writer = inject(ReportSave)
    private saving = false
    private readonly api = window.diagnostics
    private readonly injector = inject(Injector)
    private readonly destroy = inject(DestroyRef)
    private readonly browse = viewChild<ElementRef<HTMLButtonElement>>('browse')
    private readonly list = viewChild<ElementRef<HTMLElement>>('list')
    private readonly title = viewChild.required<ElementRef<HTMLElement>>('title')
    private readonly text = viewChild<ElementRef<HTMLTextAreaElement>>('text')
    private readonly saveButton = viewChild<ElementRef<HTMLButtonElement>>('saveButton')
    constructor() {
        afterNextRender(() => {
            if (this.target()) this.title().nativeElement.focus()
        })
        this.destroy.onDestroy(() => {
            if (!this.saving) this.discard(this.preview())
        })
    }
    private discard(report: ReportPreview | null) {
        if (report) void this.api?.discardReport(report.id).catch(() => undefined)
    }
    edit() {
        this.writer.status.set('')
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
        if (type !== 'import' || !this.api) return
        this.busy.set('Reading import history…')
        try {
            const view = await readTraffic(this.api, null)
            const choices = new Map<string, ImportChoice>()
            // An event may have reached disk before the history snapshot on a crash.
            for (const row of this.entries()) {
                const id = row.fields['importId']
                if (typeof id === 'string' && row.time < (choices.get(id)?.start ?? Infinity))
                    choices.set(id, { importId: id, start: row.time })
            }
            for (const row of [...(view.data?.history ?? []), view.active]) {
                if (row?.kind === 'import')
                    choices.set(row.importId, { start: row.start, importId: row.importId, summary: row })
            }
            const history = [...choices.values()].sort((a, b) => b.start - a.start)
            this.offset.set(0)
            const selected = this.selected()
            if (selected) this.selected.set(history.find(row => row.importId === selected.importId) ?? null)
            const focus = this.browse()?.nativeElement === document.activeElement
            this.imports.set(history)
            if (focus && !this.destroy.destroyed)
                afterNextRender(() => this.list()?.nativeElement.focus(), { injector: this.injector })
        } catch {
            this.imports.set(null)
            this.message.set('Could not read history. Select One import to try again.')
        } finally {
            this.busy.set('')
        }
    }
    async prepare() {
        const scope = this.scope()
        if (!scope || this.busy() || this.writer.busy() || !this.api) return
        this.writer.status.set('')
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
        this.saving = true
        this.busy.set('Saving report…')
        this.message.set('')
        await this.writer.write(report.id)
        this.saving = false
        this.busy.set('')
        if (this.destroy.destroyed) this.discard(report)
        else
            afterNextRender(
                () => {
                    if (document.activeElement === document.body) this.saveButton()?.nativeElement.focus()
                },
                { injector: this.injector },
            )
    }
}
