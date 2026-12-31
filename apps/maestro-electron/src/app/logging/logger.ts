import { AsyncLocalStorage } from 'node:async_hooks'
import {
    type DiagnosticEntry,
    type DiagnosticFields,
    type DiagnosticRecord,
    diagnosticEntry,
} from '@release-maestro/core'
import { randomUUID } from 'node:crypto'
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
        console.error('[main:process] process.uncaught-exception', error)
    })
    process.on('unhandledRejection', (reason: unknown) =>
        createMainLogger('process').error('process.unhandled-rejection', reason),
    )
}

export function writeDiagnosticEntry(
    entry: DiagnosticEntry,
    source: DiagnosticRecord['source'],
    original?: { fields?: DiagnosticFields; error?: unknown },
): void {
    // Renderer console output is mirrored directly from Chromium, including repeats.
    // Never pass terminal arguments to the file writer, even when stderr is piped.
    // Chromium flattens JS objects to "[object Object]". Include the structured
    // context alongside the original console message for application incidents.
    if (
        source !== 'renderer' ||
        (entry.scope !== 'chromium' && (entry.level === 'warn' || entry.level === 'error'))
    ) {
        console[entry.level](
            `[${source}:${entry.scope}] ${entry.event}`,
            { ...entry.fields, ...original?.fields },
            ...(original?.error === undefined ? [] : [original.error]),
        )
    }
    if (!files || (!debug && entry.level === 'debug')) return
    files.enqueue(record(entry, source))
}

export function createMainLogger(scope: string) {
    const emit = (
        level: DiagnosticEntry['level'],
        event: string,
        fields?: DiagnosticFields,
        error?: unknown,
    ) => {
        const importId = scope === 'apple-mail' || scope === 'bandcamp' ? importContext.getStore() : undefined
        const context = importId ? { ...fields, importId } : fields
        writeDiagnosticEntry(diagnosticEntry(level, scope, event, context, error), 'main', {
            fields: context,
            error,
        })
    }
    return {
        debug: (event: string, fields?: DiagnosticFields) => emit('debug', event, fields),
        info: (event: string, fields?: DiagnosticFields) => emit('info', event, fields),
        warn: (event: string, fields?: DiagnosticFields, error?: unknown) =>
            emit('warn', event, fields, error),
        error: (event: string, error: unknown, fields?: DiagnosticFields) =>
            emit('error', event, fields, error),
        errorEvent: (event: string, fields?: DiagnosticFields) => emit('error', event, fields),
    }
}
