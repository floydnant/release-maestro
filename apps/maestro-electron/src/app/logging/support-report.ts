import { randomUUID } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import {
    bandcampRecordSchema,
    requestSchema,
    decisionSchema,
    reportSelectionSchema,
    type BandcampRecord,
    type BandcampView,
    type DiagnosticRecord,
    type ReportImport,
    type ReportManifest,
    type ReportSelection,
    type ReportPreview,
} from '@release-maestro/core'
import { readRecord } from './records'
import { exportableEvent } from './report-events'

interface Sources {
    logs: { buffers: Buffer[]; gap: boolean; dropped: number; advanced?: boolean }
    traffic: BandcampView
    sessionId: string
    version: string
    platform: NodeJS.Platform
    readme: string
    identify: (url: string) => string | undefined
}
export interface FrozenReport {
    preview: ReportPreview
    pages: string[]
}

const invalid = 'Skipped damaged or unsupported records.'
// The picker and the preview use the same validated file and history records.
// The viewer may still be backfilling, or may retain records rotated off disk.
async function retainedRecords(
    logs: Sources['logs'],
    traffic: BandcampView,
    gaps: Set<string>,
    signal?: AbortSignal,
) {
    let nextYield = performance.now() + 5
    const pause = async () => {
        await yieldTurn()
        signal?.throwIfAborted()
        nextYield = performance.now() + 5
    }
    const events: DiagnosticRecord[] = []
    const history: BandcampRecord[] = []
    const previous = new Map<string, number>()
    const missingSequence = new Set<string>()
    const retainedImports = new Set<string>()
    const retainedLogs = new Set<string>()
    const retainedSessions = new Set<string>()
    for (const bytes of logs.buffers) {
        let start = 0
        while (start < bytes.length) {
            if (performance.now() >= nextYield) await pause()
            const end = bytes.indexOf(10, start)
            if (end < 0) {
                gaps.add(invalid)
                break
            }
            const row =
                end > start && end - start <= 96 * 1024
                    ? readRecord(bytes.toString('utf8', start, end))
                    : undefined
            const empty = end === start
            start = end + 1
            if (empty) continue
            if (!row) {
                gaps.add(invalid)
                continue
            }
            if (row.seq !== (previous.get(row.sessionId) ?? 0) + 1) missingSequence.add(row.sessionId)
            previous.set(row.sessionId, row.seq)
            if (!exportableEvent(row)) {
                gaps.add('Skipped events outside the report vocabulary.')
                continue
            }
            retainedSessions.add(row.sessionId)
            if (typeof row.fields.importId === 'string')
                retainedLogs.add(row.sessionId + ':' + row.fields.importId)
            events.push(row)
        }
    }
    for (const raw of [...(traffic.data?.history ?? []), ...(traffic.active ? [traffic.active] : [])]) {
        if (performance.now() >= nextYield) await pause()
        const result = bandcampRecordSchema.safeParse(raw)
        if (result.success && result.data.start <= result.data.end) {
            history.push(result.data)
            if (result.data.kind === 'import')
                retainedImports.add(result.data.sessionId + ':' + result.data.importId)
        } else gaps.add(invalid)
    }
    return { events, history, missingSequence, retainedSessions, retainedImports, retainedLogs }
}

export async function reportImports(logs: Sources['logs'], traffic: BandcampView) {
    const choices = new Map<string, ReportImport>()
    const gaps = new Set<string>()
    const { events, history } = await retainedRecords(logs, traffic, gaps)
    for (const row of events) {
        const id = row.fields.importId
        if (typeof id === 'string' && row.time < (choices.get(id)?.start ?? Infinity))
            choices.set(id, { importId: id, start: row.time })
    }
    for (const row of history) {
        if (row.kind !== 'import') continue
        const { importId, start, mode, trigger, outcome, exported } = row
        choices.set(importId, { start, importId, summary: { mode, trigger, outcome, exported } })
    }
    return {
        rows: [...choices.values()].sort((a, b) => b.start - a.start),
        partial: logs.gap || !!logs.dropped || traffic.gap || !!gaps.size,
    }
}

const margin = 5 * 60 * 1000
const pageSize = 32768
/** Preview and save share these exact UTF-8 lines. No path, unvalidated
 * diagnostic text or renderer-provided content is copied to the report. */
export async function buildReport(
    input: ReportSelection,
    source: Sources,
    signal: AbortSignal,
): Promise<FrozenReport> {
    signal.throwIfAborted()
    const selection = reportSelectionSchema.parse(input)
    const { scope } = selection
    const { sessionId, logs, traffic } = source
    const exportedAt = Date.now()
    const gaps = new Set<string>()
    const manifest: ReportManifest = {
        v: 1,
        kind: 'report',
        selection,
        exportedAt,
        version: source.version,
        platform: source.platform,
        from: null,
        until: null,
        events: 0,
        imports: 0,
        intervals: 0,
        requests: 0,
        decisions: 0,
        gaps: [],
    }
    if (logs.advanced)
        gaps.add(
            'Events arrived while reading logs. Traffic and import summaries may include newer activity.',
        )
    if (logs.gap) gaps.add('One or more log files could not be read.')
    if (logs.dropped) gaps.add('The current writer reports dropped events.')
    if (traffic.gap) gaps.add('Some history or release decisions are unavailable.')
    if (selection.includeRequests && traffic.evicted) gaps.add('Older request details were evicted.')
    let nextYield = performance.now() + 5
    const pause = async () => {
        await yieldTurn()
        signal.throwIfAborted()
        nextYield = performance.now() + 5
    }
    const { events, history, missingSequence, retainedSessions, retainedImports, retainedLogs } =
        await retainedRecords(logs, traffic, gaps, signal)
    const requests = []
    if (selection.includeRequests) {
        for (const raw of traffic.data?.requests ?? []) {
            if (performance.now() >= nextYield) await pause()
            const parsed = requestSchema.safeParse(raw)
            if (parsed.success) requests.push(parsed.data)
            else gaps.add(invalid)
        }
    }
    let from = Infinity,
        until = -Infinity
    let session: string | undefined
    const cover = (start: number, end = start) => {
        from = Math.min(from, start)
        until = Math.max(until, end + 1)
    }
    if (scope.type === 'range') {
        from = scope.from
        until = scope.until
    } else if (scope.type === 'import') {
        const summary = history.find(r => r.kind === 'import' && r.importId === scope.importId)
        if (summary) {
            session = summary.sessionId
            cover(summary.start, summary.end)
        } else gaps.add('No retained summary for this import.')
        for (const row of events) {
            if (performance.now() >= nextYield) await pause()
            if (row.fields['importId'] !== scope.importId) continue
            session ??= row.sessionId
            if (row.sessionId === session)
                cover(Math.min(row.time, row.observed), Math.max(row.time, row.observed))
        }
        // A terminal event may outlive both the summary and earlier logs.
        // Include directly linked attempts before computing the surrounding margin.
        if (session === sessionId)
            for (const row of requests) if (row.importId === scope.importId) cover(row.startedAt)
        if (!session) throw new Error('Import unavailable')
        from = Math.max(0, from - margin)
        until = Math.min(until + margin, Math.max(exportedAt + 1, until))
    } else {
        if (scope.type === 'session') session = sessionId
        for (const row of events) {
            if (performance.now() >= nextYield) await pause()
            if (!session || row.sessionId === session)
                cover(Math.min(row.time, row.observed), Math.max(row.time, row.observed))
        }
        for (const row of history) if (!session || row.sessionId === session) cover(row.start, row.end)
    }
    const same = (id: string) => !session || session === id
    const overlaps = (start: number, end = start) => start < until && end >= from
    if (session) manifest.sessionId = session
    const pages: string[] = []
    let page = ''
    const add = (row: unknown) => {
        const line = JSON.stringify(row) + '\n'
        if (page && page.length + line.length > pageSize) {
            pages.push(page)
            page = ''
        }
        page += line
    }
    const includedImports = new Set<string>()
    const decisionImports = new Set<string>()
    const sessions = new Set<string>()

    const loggedImports = new Set<string>()
    let older = false
    for (const row of history) {
        if (performance.now() >= nextYield) await pause()
        if (!same(row.sessionId) || !overlaps(row.start, row.end)) continue
        if (row.kind === 'import') {
            if (scope.type === 'import' && row.importId !== scope.importId) continue
            includedImports.add(row.sessionId + ':' + row.importId)
            if (
                row.sessionId === sessionId &&
                (scope.type !== 'range' || (row.start >= from && row.end < until))
            )
                decisionImports.add(row.importId)
            else if (row.sessionId === sessionId && selection.includeRequests)
                gaps.add('Release decisions for imports crossing the selection boundary are omitted.')
            manifest.imports++
            if (row.outcome === 'interrupted' || row.outcome === 'running')
                gaps.add('Some imports have no final outcome.')
        } else manifest.intervals++
        sessions.add(row.sessionId)
        if (row.sessionId !== sessionId) older = true
        add(row)
    }
    if (selection.includeRequests && same(sessionId)) {
        for (const row of requests) {
            if (performance.now() >= nextYield) await pause()
            if ((scope.type === 'range' || scope.type === 'import') && !overlaps(row.startedAt)) continue
            if (scope.type === 'import' && row.importId && row.importId !== scope.importId) continue
            if (scope.type === 'all' || scope.type === 'session') cover(row.startedAt)
            const id = (link: string | undefined) => {
                if (!link) return undefined
                const value = source.identify(link)
                if (value && /^[0-9a-f]{32}$/.test(value)) return value
                gaps.add('Some release identifiers were unavailable.')
                return undefined
            }
            add({
                v: 1,
                kind: 'request',
                sessionId,
                id: row.id,
                chainId: row.chainId,
                hop: row.hop,
                retry: row.retry,
                purpose: row.purpose,
                importId: row.importId,
                lookup: row.lookup,
                itemId: row.itemId,
                host: row.host,
                startedAt: row.startedAt,
                headersAt: row.headersAt,
                queueWaitMs: row.queueWaitMs,
                status: row.status,
                durationMs: row.durationMs,
                retryAfterMs: row.retryAfterMs,
                epoch: row.epoch,
                failed: row.failed,
                urlId: id(row.url),
                redirectId: id(row.redirectTo),
            })
            manifest.requests++
            if (row.durationMs === null) gaps.add('Some attempts were still in flight at preview time.')
        }
        for (const raw of traffic.data?.decisions ?? []) {
            if (performance.now() >= nextYield) await pause()
            const row = decisionSchema.safeParse(raw)
            if (!row.success) {
                gaps.add(invalid)
                continue
            }
            // Decisions have no timestamp. A range needs a fully covered
            // summary, but a session can outlive its 30-day summaries.
            if (scope.type === 'import' && row.data.importId !== scope.importId) continue
            if (!decisionImports.has(row.data.importId)) {
                if (!retainedImports.has(sessionId + ':' + row.data.importId)) {
                    gaps.add(
                        scope.type === 'range'
                            ? 'Omitted undated decisions without a retained import summary.'
                            : 'Some release decisions have no retained summary or time bounds.',
                    )
                }
                if (scope.type === 'range') continue
            }
            add({
                v: 1,
                kind: 'decision',
                sessionId,
                importId: row.data.importId,
                notification: row.data.notification,
                lookup: row.data.lookup,
                result: row.data.result,
                itemId: row.data.itemId,
                hydration: row.data.hydration,
            })
            manifest.decisions++
        }
    }
    for (const row of events) {
        if (performance.now() >= nextYield) await pause()
        if (!same(row.sessionId) || (!overlaps(row.time) && !overlaps(row.observed))) continue
        if (scope.type === 'import' && row.fields['importId'] && row.fields['importId'] !== scope.importId)
            continue
        if (row.sessionId !== sessionId) older = true
        if (row.event === 'diagnostics.lost') gaps.add('The writer reported lost events in this selection.')
        if (typeof row.fields['importId'] === 'string')
            loggedImports.add(row.sessionId + ':' + row.fields['importId'])

        if (missingSequence.has(row.sessionId))
            gaps.add('Log sequences have gaps or are out of order. Older events may have rotated away.')
        add(row)
        manifest.events++
    }
    if (page) pages.push(page)
    if ([...sessions].some(id => !retainedSessions.has(id)))
        gaps.add('Some sessions lack retained log events.')
    if (scope.type === 'range' && scope.until > exportedAt + 1)
        gaps.add('The range extends beyond this snapshot.')
    if (!manifest.events) gaps.add('No retained events in this scope.')
    if (
        scope.type === 'range' &&
        [...includedImports].some(id => !loggedImports.has(id) && retainedLogs.has(id))
    )
        gaps.add('Some import events fall outside this time range.')
    if ([...includedImports].some(id => !retainedLogs.has(id)))
        gaps.add('Some imports have only a summary. Related logs have expired or are missing.')
    if ([...loggedImports].some(id => !retainedImports.has(id)))
        gaps.add('Some events have no matching import summary. History may have expired.')
    if (older && selection.includeRequests) gaps.add('Request details do not survive restart.')
    if (scope.type === 'range' && (!events.length || !events.some(row => row.observed <= from)))
        gaps.add('The start of the range predates retained log coverage.')
    manifest.from = Number.isFinite(from) ? from : null
    manifest.until = Number.isFinite(until) ? until : null
    manifest.gaps = [...gaps]
    const first =
        JSON.stringify(manifest) +
        '\n' +
        JSON.stringify({ v: 1, kind: 'readme', lines: source.readme.split('\n') }) +
        '\n'
    pages.unshift(first)
    let bytes = 0
    for (const part of pages) {
        if (performance.now() >= nextYield) await pause()
        bytes += Buffer.byteLength(part)
    }
    return { pages, preview: { id: randomUUID(), manifest, first, bytes, pages: pages.length } }
}
