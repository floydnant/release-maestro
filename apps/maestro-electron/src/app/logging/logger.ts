import { AsyncLocalStorage } from 'node:async_hooks'
import {
    type DiagnosticEntry,
    type LogCursor,
    type DiagnosticFields,
    type DiagnosticRecord,
    diagnosticEntry,
} from '@release-maestro/core'
import { randomUUID } from 'node:crypto'
import type { MainEvent, DiagnosticScope } from './report-events'
import { DiagnosticFiles } from './diagnostic-files'
import { releaseIdentity } from './identity'
import { localRecord } from './records'

// Capture IDs at the start of each operation. Long-lived worker streams must
// read the request's saved context, never the context that spawned the worker.
export const scanContext = new AsyncLocalStorage<number>()
export const importContext = new AsyncLocalStorage<string>()
export const sessionId = randomUUID()
let seq = 0
let files: DiagnosticFiles | undefined
let debug = false
let version = '0.0.0'
let identify: ((url: string) => string | undefined) | undefined
export const isDebugLoggingEnabled = () => debug
export const releaseUrlId = (url: string) => identify?.(url)
export const flushLogging = () => files?.flush()
export const latestSequence = () => seq
export function snapshotLogs() {
    if (!files) throw new Error('Diagnostics unavailable')
    return files.snapshot()
}
export function readLogPage(cursor: LogCursor | null) {
    if (!files) throw new Error('Diagnostics unavailable')
    return files.read(cursor)
}
function record(entry: DiagnosticEntry, source: DiagnosticRecord['source'] = 'main') {
    return localRecord(entry, source, sessionId, ++seq, version)
}

export function initializeLogging(
    directory: string,
    packaged: boolean,
    appVersion: string,
    config: string,
    guide: string,
): void {
    if (files) return
    version = appVersion
    debug = !packaged || process.env['RELEASE_MAESTRO_LOG_LEVEL'] === 'debug'
    files = new DiagnosticFiles(
        directory,
        dropped => record(diagnosticEntry('warn', 'logging', 'diagnostics.lost', { dropped })),
        guide,
    )
    void releaseIdentity(config)
        .then(id => {
            identify = id
        })
        .catch(() => createMainLogger('logging').warn('diagnostics.identity.unavailable'))
    process.on('uncaughtExceptionMonitor', error => {
        files?.finalWrite(
            record(diagnosticEntry('error', 'process', 'process.uncaught-exception', {}, error)),
        )
    })
    process.on('unhandledRejection', (reason: unknown) =>
        createMainLogger('process').error('process.unhandled-rejection', reason),
    )
}

export function writeDiagnosticEntry(entry: DiagnosticEntry, source: DiagnosticRecord['source']): void {
    if (source !== 'renderer') console[entry.level](`[${source}:${entry.scope}] ${entry.event}`, entry.fields)
    if (!files || (!debug && entry.level === 'debug')) return
    files.enqueue(record(entry, source))
}

export function createMainLogger(scope: DiagnosticScope) {
    const emit = (
        level: DiagnosticEntry['level'],
        event: MainEvent,
        fields?: DiagnosticFields,
        error?: unknown,
    ) => {
        const importId = scope === 'apple-mail' || scope === 'bandcamp' ? importContext.getStore() : undefined
        writeDiagnosticEntry(
            diagnosticEntry(level, scope, event, importId ? { ...fields, importId } : fields, error),
            'main',
        )
    }
    return {
        debug: (event: MainEvent, fields?: DiagnosticFields) => emit('debug', event, fields),
        info: (event: MainEvent, fields?: DiagnosticFields) => emit('info', event, fields),
        warn: (event: MainEvent, fields?: DiagnosticFields) => emit('warn', event, fields),
        error: (event: MainEvent, error: unknown, fields?: DiagnosticFields) =>
            emit('error', event, fields, error),
        errorEvent: (event: MainEvent, fields?: DiagnosticFields) => emit('error', event, fields),
    }
}
