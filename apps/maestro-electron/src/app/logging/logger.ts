import {
    DiagnosticEntry,
    DiagnosticFields,
    DiagnosticPreviewEntry,
    diagnosticEntry,
    parseDiagnosticEntry,
} from '@release-maestro/core'
// The Electron entry point also registers generic IPC handlers. Only our validated channel may write.
import electronLog from 'electron-log/node'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const sessionId = randomUUID()
const LOG_SIZE_BYTES = 5 * 1024 * 1024
let logFiles: [backup: string, current: string] | undefined

export const isDebugLoggingEnabled = (): boolean => electronLog.transports.file.level === 'debug'

/** Configure before app services start, so the first startup failure reaches a file. */
export function initializeLogging(directory: string, packaged: boolean): void {
    if (logFiles) return
    const current = join(directory, 'main.log')
    const backup = join(directory, 'main.old.log')
    logFiles = [backup, current]

    electronLog.transports.file.resolvePathFn = () => current
    electronLog.transports.file.maxSize = LOG_SIZE_BYTES
    electronLog.transports.file.archiveLogFn = file => {
        try {
            renameSync(file.path, backup)
        } catch {
            // A locked backup must not add electron-log's text marker or partial JSON records.
            const retainedBytes = Math.min(Math.round(electronLog.transports.file.maxSize / 4), 256 * 1024)
            const tail = readFileSync(file.path).subarray(-retainedBytes)
            const completeLines = tail.subarray(tail.indexOf(0x0a) + 1, tail.lastIndexOf(0x0a) + 1)
            writeFileSync(file.path, completeLines, { flag: 'w', mode: 0o600 })
        }
    }
    electronLog.transports.file.level =
        process.env['RELEASE_MAESTRO_LOG_LEVEL'] === 'debug' || !packaged ? 'debug' : 'info'
    electronLog.transports.file.writeOptions = { encoding: 'utf8', flag: 'a', mode: 0o600 }
    electronLog.transports.file.format = ({ message }) => [
        JSON.stringify({
            time: message.date.toISOString(),
            level: message.level,
            sessionId,
            ...(message.data[0] as object),
        }),
    ]
    electronLog.transports.console.level = 'debug'

    process.on('uncaughtExceptionMonitor', error => {
        createMainLogger('process').error('process.uncaught-exception', error)
    })
    process.on('unhandledRejection', (reason: unknown) => {
        createMainLogger('process').error('process.unhandled-rejection', reason)
    })
}

export function writeDiagnosticEntry(entry: DiagnosticEntry, source: DiagnosticPreviewEntry['source']): void {
    const record = { source, scope: entry.scope, event: entry.event, fields: entry.fields }
    if (logFiles) electronLog[entry.level](record)
    else console[entry.level](`[${source}:${entry.scope}] ${entry.event}`, entry.fields)
}

export function createMainLogger(scope: string) {
    return {
        debug: (event: string, fields?: DiagnosticFields) =>
            writeDiagnosticEntry(diagnosticEntry('debug', scope, event, fields), 'main'),
        info: (event: string, fields?: DiagnosticFields) =>
            writeDiagnosticEntry(diagnosticEntry('info', scope, event, fields), 'main'),
        warn: (event: string, fields?: DiagnosticFields) =>
            writeDiagnosticEntry(diagnosticEntry('warn', scope, event, fields), 'main'),
        error: (event: string, error: unknown, fields?: DiagnosticFields) =>
            writeDiagnosticEntry(diagnosticEntry('error', scope, event, fields, error), 'main'),
        errorEvent: (event: string, fields?: DiagnosticFields) =>
            writeDiagnosticEntry(diagnosticEntry('error', scope, event, fields), 'main'),
    }
}

/** Files are bounded by the file transport. Read the old file first to preserve time order. */
export async function readDiagnosticLines(): Promise<string[]> {
    if (!logFiles) return []
    const files = await Promise.all(
        logFiles.map(async path => {
            try {
                return await readFile(path, 'utf8')
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
                throw error
            }
        }),
    )
    return files.flatMap(text =>
        text.split('\n').filter(line => {
            // Earlier rotation fallbacks and interrupted writes can leave malformed records.
            try {
                JSON.parse(line)
                return true
            } catch {
                return false
            }
        }),
    )
}

/** The dialog shows recent events newest first. Exports keep the original file order. */
export async function readDiagnosticPreview(): Promise<DiagnosticPreviewEntry[]> {
    const lines = await readDiagnosticLines()
    const preview: DiagnosticPreviewEntry[] = []
    for (const line of lines.reverse()) {
        if (preview.length === 20) break
        const record: unknown = JSON.parse(line)
        if (!record || typeof record !== 'object' || !('time' in record) || !('source' in record)) continue
        const { time, source } = record
        if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) continue
        if (source !== 'main' && source !== 'renderer' && source !== 'worker') continue
        const entry = parseDiagnosticEntry(record)
        if (entry) preview.push({ time, source, ...entry })
    }
    return preview
}
