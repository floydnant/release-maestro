import {
    DiagnosticEntry,
    DiagnosticFields,
    DiagnosticPreviewEntry,
    diagnosticEntry,
    diagnosticErrorSummary,
    parseDiagnosticEntry,
} from '@release-maestro/core'
// The Electron entry point also registers generic IPC handlers. Only our validated channel may write.
import electronLog from 'electron-log/node'
import { randomUUID } from 'node:crypto'
import {
    appendFileSync,
    chmodSync,
    closeSync,
    lstatSync,
    openSync,
    readFileSync,
    readSync,
    renameSync,
    writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const sessionId = randomUUID()
const LOG_SIZE_BYTES = 5 * 1024 * 1024
let logFiles: [backup: string, current: string] | undefined

export const isDebugLoggingEnabled = (): boolean => electronLog.transports.file.level === 'debug'

// The transport's mode applies only to new files. A crash can also leave an unterminated
// record that would swallow the first event of this session.
function prepareExistingLog(path: string, active: boolean): void {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile()) throw new Error('Invalid diagnostic log file')
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) chmodSync(path, 0o600)
    if (!active || stat.size === 0) return

    const fd = openSync(path, 'r')
    try {
        const last = Buffer.alloc(1)
        if (readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 0x0a) appendFileSync(path, '\n')
    } finally {
        closeSync(fd)
    }
}

/** Configure before app services start, so the first startup failure reaches a file. */
export function initializeLogging(directory: string, packaged: boolean): void {
    if (logFiles) return
    const current = join(directory, 'main.log')
    const backup = join(directory, 'main.old.log')
    try {
        prepareExistingLog(current, true)
        prepareExistingLog(backup, false)
        logFiles = [backup, current]
    } catch (error) {
        // Keep the app and console usable when we cannot safely append to the local log.
        createMainLogger('logging').errorEvent('diagnostics.files.unavailable', diagnosticErrorSummary(error))
    }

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

async function readLines(path: string): Promise<string[]> {
    try {
        return (await readFile(path, 'utf8')).split('\n').filter(Boolean)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
    }
}

// Older rotation fallbacks and interrupted writes can leave malformed records.
function parseLine(line: string): unknown {
    try {
        return JSON.parse(line)
    } catch {
        return undefined
    }
}

function diagnosticFiles(): [string, string] {
    if (!logFiles) throw new Error('Diagnostic logs are unavailable')
    return logFiles
}

/** Preserve the original records and chronological order in the export. */
export async function readDiagnosticLines(): Promise<string[]> {
    const files = await Promise.all(diagnosticFiles().map(readLines))
    return files.flat().filter(line => parseLine(line) !== undefined)
}

/** The dialog normally needs only the last few records of the active file. */
export async function readDiagnosticPreview(): Promise<DiagnosticPreviewEntry[]> {
    const [backup, current] = diagnosticFiles()
    const preview: DiagnosticPreviewEntry[] = []
    for (const path of [current, backup]) {
        const lines = await readLines(path)
        for (const line of lines.reverse()) {
            const record = parseLine(line)
            if (!record || typeof record !== 'object' || !('time' in record) || !('source' in record))
                continue
            const { time, source } = record
            if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) continue
            if (source !== 'main' && source !== 'renderer' && source !== 'worker') continue
            const entry = parseDiagnosticEntry(record)
            if (entry) preview.push({ time, source, ...entry })
            if (preview.length === 20) return preview
        }
    }
    return preview
}
