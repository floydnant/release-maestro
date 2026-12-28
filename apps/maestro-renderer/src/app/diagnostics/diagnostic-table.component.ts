import { DatePipe } from '@angular/common'
import {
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
import { DiagnosticDetailsComponent } from './diagnostic-details.component'
import { operation } from './viewer-state'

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
        row.fields['requestId'] !== f.operation
    )
        return false
    return !f.query || JSON.stringify(row).toLowerCase().includes(f.query.toLowerCase())
}
@Component({
    selector: 'app-diagnostic-table',
    imports: [
        DatePipe,
        HlmButton,
        HlmInput,
        HlmTableImports,
        HlmSelectImports,
        HlmOverflowTooltip,
        DiagnosticDetailsComponent,
    ],
    templateUrl: './diagnostic-table.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'flex min-h-0 flex-1 flex-col' },
})
export class DiagnosticTableComponent {
    readonly entries = input.required<DiagnosticRecord[]>()
    readonly sessionId = input.required<string>()
    readonly scope = input.required<{ operation: string; session: string; query?: string }>()
    readonly filters = filters
    readonly filter = linkedSignal(() => ({
        ...emptyFilters,
        query: this.scope().query ?? '',
        operation: this.scope().operation,
        Session: this.scope().session,
    }))
    readonly choices = computed(() => {
        const entries = this.entries()
        return {
            Level: ['error', 'warn', 'info', 'debug'],
            Process: ['main', 'renderer', 'worker'],
            Session: [...new Set([this.sessionId(), ...entries.map(r => r.sessionId)])],
            Subsystem: [...new Set(entries.map(r => r.scope))].sort(),
        }
    })
    readonly search = viewChild.required<ElementRef<HTMLInputElement>>('search')
    readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport')
    readonly paused = signal<DiagnosticRecord[] | null>(null)
    readonly selected = signal<DiagnosticRecord | null>(null)
    readonly offset = signal(0)
    readonly visible = computed(() => {
        const filter = this.filter()
        return (this.paused() ?? this.entries()).filter(row => matches(row, filter))
    })
    readonly incoming = computed(() => {
        const paused = this.paused()
        if (!paused) return 0
        const first = paused[0]
        const filter = this.filter()
        let count = 0
        for (const row of this.entries()) {
            if (row === first) break
            if (matches(row, filter)) count++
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
        if (!this.paused()) this.paused.set(this.entries())
    }
    resume() {
        this.paused.set(null)
        this.resetScroll()
    }
    scroll() {
        const top = this.viewport().nativeElement.scrollTop
        if (top > 0) this.pause()
        this.offset.set(Math.max(0, Math.floor(top / this.rowHeight) - 8))
    }
    toggle(row: DiagnosticRecord) {
        this.pause()
        this.selected.update(current => (current === row ? null : row))
    }
}
