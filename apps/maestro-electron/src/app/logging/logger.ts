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

export function createMainLogger(scope: string) {
    const emit = (
        level: DiagnosticEntry['level'],
        event: string,
        fields?: DiagnosticFields,
        error?: unknown,
    ) => {
        writeDiagnosticEntry(diagnosticEntry(level, scope, event, fields, error), 'main')
    }
    return {
        debug: (event: string, fields?: DiagnosticFields) => emit('debug', event, fields),
        info: (event: string, fields?: DiagnosticFields) => emit('info', event, fields),
        warn: (event: string, fields?: DiagnosticFields) => emit('warn', event, fields),
        error: (event: string, error: unknown, fields?: DiagnosticFields) =>
            emit('error', event, fields, error),
        errorEvent: (event: string, fields?: DiagnosticFields) => emit('error', event, fields),
    }
}
