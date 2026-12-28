import { DatePipe, DecimalPipe } from '@angular/common'
import {
    afterNextRender,
    inject,
    Injector,
    ChangeDetectionStrategy,
    Component,
    computed,
    ElementRef,
    input,
    linkedSignal,
    signal,
    viewChild,
} from '@angular/core'
import type { DiagnosticRecord } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmInput } from '@spartan-ng/helm/input'
import { HlmSelectImports } from '@spartan-ng/helm/select'
import { HlmTableImports } from '@spartan-ng/helm/table'
import { HlmOverflowTooltip } from '@spartan-ng/helm/tooltip'
import { HlmCollapsibleImports } from '@spartan-ng/helm/collapsible'
import { IconComponent } from '../shared/components/icon/icon.component'
import { DiagnosticDetailsComponent } from './diagnostic-details.component'
import { eventKey, operation } from './viewer-state'

const filters = ['Level', 'Process', 'Subsystem', 'Session'] as const
export const emptyFilters = {
    Level: '',
    Process: '',
    Subsystem: '',
    Session: '',
    query: '',
    after: '',
    before: '',
    operation: '',
}
type Filter = typeof emptyFilters
export function matches(row: DiagnosticRecord, f: Filter) {
    if (
        (f.Level && row.level !== f.Level) ||
        (f.Process && row.source !== f.Process) ||
        (f.Subsystem && row.scope !== f.Subsystem) ||
        (f.Session && row.sessionId !== f.Session)
    )
        return false
    if (
        (f.after && row.time < Date.parse(f.after)) ||
        (f.before && row.time >= Date.parse(f.before) + 60_000)
    )
        return false
    if (
        f.operation &&
        operation(row).toLowerCase() !== f.operation.toLowerCase() &&
        row.fields['requestId'] !== f.operation &&
        row.fields['itemId'] !== f.operation &&
        !(typeof row.fields['chainId'] === 'number' && f.operation === 'chain ' + row.fields['chainId'])
    )
        return false
    return !f.query || JSON.stringify(row).toLowerCase().includes(f.query.toLowerCase())
}
@Component({
    selector: 'app-diagnostic-table',
    imports: [
        DatePipe,
        DecimalPipe,
        HlmButton,
        HlmInput,
        HlmTableImports,
        HlmSelectImports,
        HlmCollapsibleImports,
        IconComponent,
        HlmOverflowTooltip,
        DiagnosticDetailsComponent,
    ],
    templateUrl: './diagnostic-table.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'flex min-h-0 flex-1 flex-col', '(keydown.escape)': 'escape($event)' },
})
export class DiagnosticTableComponent {
    readonly entries = input.required<DiagnosticRecord[]>()
    readonly sessionId = input.required<string>()
    readonly scope = input.required<{ operation: string; session: string; query?: string }>()
    readonly filters = filters
    readonly eventKey = eventKey
    readonly filter = linkedSignal(() => ({
        ...emptyFilters,
        query: this.scope().query ?? '',
        operation: this.scope().operation,
        Session: this.scope().session,
    }))
    readonly filterCount = computed(() => {
        const f = this.filter()
        return [...filters.map(key => f[key]), f.after, f.before].filter(Boolean).length
    })
    readonly arrivals = input.required<number>()
    readonly paused = signal<{ rows: DiagnosticRecord[]; arrivals: number } | null>(null)
    // Freeze only the live edge. Late backfill stays searchable beneath it.
    // Once that edge expires, keep the inspected rows until Resume.
    readonly boundary = computed(() => {
        const paused = this.paused()
        if (!paused) return 0
        const first = paused.rows[0]
        if (!first) return Math.min(this.entries().length, this.arrivals() - paused.arrivals)
        const at = this.entries().findIndex(row => row.seq === first.seq && row.sessionId === first.sessionId)
        return at < 0 ? this.entries().length : at
    })
    readonly searchable = computed(() => {
        const paused = this.paused()
        const entries = this.entries()
        if (!paused) return entries
        const after = entries.slice(this.boundary())
        return after.length < paused.rows.length ? paused.rows : after
    })
    readonly choices = computed(() => {
        const entries = this.searchable()
        return {
            Level: ['error', 'warn', 'info', 'debug'],
            Process: ['main', 'renderer', 'worker'],
            Session: [...new Set([this.sessionId(), ...entries.map(r => r.sessionId)])],
            Subsystem: [...new Set(entries.map(r => r.scope))].sort(),
        }
    })
    readonly search = viewChild.required<ElementRef<HTMLInputElement>>('search')
    readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport')
    readonly selected = signal<DiagnosticRecord | null>(null)
    readonly selectedKey = computed(() => {
        const row = this.selected()
        return row && eventKey(row)
    })
    readonly offset = signal(0)
    readonly visible = computed(() => {
        const filter = this.filter()
        return this.searchable().filter(row => matches(row, filter))
    })
    readonly incoming = computed(() => {
        const paused = this.paused()
        if (!paused) return 0
        const filter = this.filter()
        let count = 0
        const entries = this.entries()
        const boundary = this.boundary()
        for (let i = 0; i < boundary; i++) {
            const row = entries[i]
            if (row && matches(row, filter)) count++
        }
        return count
    })
    readonly page = computed(() => this.visible().slice(this.offset(), this.offset() + 80))
    readonly rowHeight = 40
    find() {
        this.search().nativeElement.focus()
        this.search().nativeElement.select()
    }
    update(key: keyof Filter, value: unknown) {
        this.filter.update(f => ({ ...f, [key]: typeof value === 'string' ? value : '' }))
        this.resetScroll()
    }
    reset() {
        this.filter.set(emptyFilters)
        this.resetScroll()
    }
    private resetScroll() {
        this.offset.set(0)
        this.viewport().nativeElement.scrollTop = 0
        this.selected.set(null)
    }
    pause() {
        const rows = this.searchable()
        const previous = this.paused()
        if (!previous || rows.length > previous.rows.length)
            this.paused.set({ rows, arrivals: previous?.arrivals ?? this.arrivals() })
    }
    resume() {
        this.paused.set(null)
        this.resetScroll()
    }
    scroll() {
        const top = this.viewport().nativeElement.scrollTop
        if (top > 0) this.pause()
        const offset = Math.max(0, Math.floor(top / this.rowHeight) - 8)
        const viewport = this.viewport().nativeElement
        const focused = document.activeElement
        if (focused && viewport.contains(focused)) {
            const row = Number(focused.closest('tr')?.getAttribute('aria-rowindex')) - 2
            if (row < offset || row >= offset + 80) viewport.focus({ preventScroll: true })
        }
        this.offset.set(offset)
    }
    private readonly injector = inject(Injector)
    private readonly panel = viewChild<ElementRef<HTMLElement>>('panel')
    private expandedButton() {
        return this.viewport().nativeElement.querySelector<HTMLButtonElement>('button[aria-expanded=true]')
    }
    escape(event: Event) {
        const target = event.target
        if (
            this.selected() &&
            target instanceof Node &&
            (this.viewport().nativeElement.contains(target) || this.panel()?.nativeElement.contains(target))
        ) {
            event.preventDefault()
            this.close()
        }
    }
    close() {
        const button = this.expandedButton()
        this.selected.set(null)
        const destination = button ?? this.viewport().nativeElement
        destination.focus({ preventScroll: true })
        button?.scrollIntoView({ block: 'nearest' })
    }
    toggle(row: DiagnosticRecord, activation: MouseEvent) {
        this.pause()
        this.selected.set(this.selectedKey() === eventKey(row) ? null : row)
        if (this.selected())
            afterNextRender(
                () => {
                    const panel = this.panel()?.nativeElement
                    this.expandedButton()?.scrollIntoView({ block: 'nearest' })
                    panel?.scrollTo(0, 0)
                    if (activation.detail === 0 && this.selected() === row)
                        panel?.querySelector('button')?.focus({ preventScroll: true })
                },
                { injector: this.injector },
            )
    }
}
