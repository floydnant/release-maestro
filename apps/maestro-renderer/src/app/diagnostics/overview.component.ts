import { ChangeDetectionStrategy, Component, computed, input, output, signal, effect } from '@angular/core'
import { DatePipe, DecimalPipe } from '@angular/common'
import { HlmButton } from '@spartan-ng/helm/button'
import type { DiagnosticRecord } from '@release-maestro/core'
import { IconComponent } from '../shared/components/icon/icon.component'
import { eventKey, operation, type ViewerState } from './viewer-state'

const numbers = new Intl.NumberFormat('en-US')

export function outcome(row: DiagnosticRecord) {
    const fields = row.fields
    const name = row.event === 'library.scan.finished' ? 'Library scan' : 'Email import'
    const result = fields['outcome'] ?? row.event.split('.').at(-1)
    const details = [
        [fields['skipped'], 'skipped emails'],
        [fields['failedFiles'], 'file errors'],
        [fields['coverFailureCount'], 'cover errors'],
        [fields['unavailableFolders'], 'unavailable folders'],
    ]
        .filter(([n]) => Number(n) > 0)
        .map(([n, label]) => numbers.format(Number(n)) + ' ' + label)
    const duration = fields['durationMs']
    if (typeof duration === 'number') details.unshift(numbers.format(duration) + ' ms')
    return { title: name + ' · ' + result, details: details.join(' · ') }
}
export function groupProblems(rows: DiagnosticRecord[]) {
    const groups = new Map<string, { key: string; row: DiagnosticRecord; count: number }>()
    for (const row of rows) {
        if (row.level !== 'warn' && row.level !== 'error') continue
        const key = [
            row.sessionId,
            operation(row),
            row.event,
            row.level,
            row.fields['category'],
            row.fields['errorCode'],
        ].join(':')
        const group = groups.get(key) ?? { key, row, count: 0 }
        group.count += Number(row.fields['repeated']) || 1
        groups.set(key, group)
    }
    return [...groups.values()].slice(0, 10)
}
@Component({
    selector: 'app-overview',
    imports: [IconComponent, HlmButton, DatePipe, DecimalPipe],
    templateUrl: './overview.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'min-h-0 flex-1 overflow-y-auto' },
})
export class OverviewComponent {
    readonly state = input.required<ViewerState>()
    readonly inspect = output<{ operation: string; session: string; query?: string }>()
    private readonly held = signal<ReturnType<typeof groupProblems> | null>(null)
    readonly rows = computed(() => this.state().rows)
    refreshProblems() {
        this.held.set(null)
    }
    holdProblems() {
        this.held.set(this.problems())
    }
    leaveProblems(event: FocusEvent) {
        if (
            event.currentTarget instanceof HTMLElement &&
            (event.relatedTarget instanceof Node
                ? event.currentTarget.contains(event.relatedTarget)
                : event.currentTarget.contains(document.activeElement))
        )
            return
        this.held.set(null)
    }
    readonly outcomes = computed(() =>
        this.rows()
            .filter(
                e =>
                    e.event === 'library.scan.finished' ||
                    /^feed\.import\.(completed|cancelled|failed)$/.test(e.event),
            )
            .slice(0, 12),
    )
    private readonly recent = computed(() => groupProblems(this.rows()))
    readonly problems = computed(() => {
        const latest = this.recent()
        const held = this.held()
        if (!held) return latest
        // Preserve the buttons and their order throughout keyboard navigation.
        const byKey = new Map(latest.map(g => [g.key, g]))
        const stable = held.map(g => byKey.get(g.key) ?? g)
        return [...stable, ...latest.filter(g => !held.some(h => h.key === g.key))].slice(0, 10)
    })
    readonly waiting = computed(() => {
        const shown = this.problems()
        return this.recent().filter(g => !shown.some(h => g.key === h.key))
    })
    constructor() {
        effect(() => {
            const active = this.state().snapshot?.active
            const outcomes = this.outcomes()
            const focused = document.activeElement
            if (!(focused instanceof HTMLElement)) return
            const { activeOperation, completedOperation } = focused.dataset
            if (
                (focused.hasAttribute('data-latest-problems') && !this.waiting().length) ||
                (activeOperation && !active?.some(item => item.operation === activeOperation)) ||
                (completedOperation && !outcomes.some(item => this.key(item) === completedOperation))
            )
                focused.closest('section')?.querySelector('h2')?.focus()
        })
    }
    readonly key = eventKey
    readonly outcome = outcome
    readonly descriptions = new Map(
        Object.entries({
            'feed.hydration.failed': 'Release details could not load',
            'bandcamp.http.rate-limited': 'Request rate limited (HTTP 429)',
            'feed.import.failed': 'Email import failed',
            'diagnostics.lost': 'Some events are missing',
            'renderer.console': 'Renderer console message',
        }),
    )
    select(row: DiagnosticRecord) {
        const id = operation(row)
        this.inspect.emit({ operation: id, session: row.sessionId, query: id ? '' : row.event })
    }
}
