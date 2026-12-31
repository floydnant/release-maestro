import {
    diagnosticEntry,
    diagnosticMessageFields,
    diagnosticScript,
    rendererEvents,
    type DiagnosticFields,
} from '@release-maestro/core'
import type { BrowserWindow } from 'electron'
import { createMainLogger, writeDiagnosticEntry } from './logger'

const windowDrains = new Set<() => void>()

export function flushWindowWarnings() {
    for (const drain of windowDrains) drain()
}

// Chromium also echoes our structured logger. Keep DevTools output intact and
// count only independent browser messages here. Only the terminal receives the original text.
const structuredEvents = new Set<string>(rendererEvents)

function consoleFields(message: string): DiagnosticFields | undefined {
    const event = /^\[[a-z-]+\] ([a-z.-]+)(?: |$)/.exec(message)?.[1]
    if (event && structuredEvents.has(event)) return
    if (message.startsWith('Failed to load resource:')) {
        return { category: 'resource', errorMessage: 'Failed to load resource' }
    }
    if (message.startsWith('[Deprecation]')) return { category: 'deprecated' }
    if (message.includes('Content Security Policy')) {
        const worker = /^Creating a worker from '/.test(message)
        const errorMessage = !worker
            ? 'Content Security Policy violation'
            : message.startsWith("Creating a worker from 'blob:")
              ? 'Content Security Policy blocked a blob worker'
              : 'Content Security Policy blocked a worker'
        return { category: 'security', errorMessage }
    }
    if (/^(Electron Security Warning|Refused to (load|execute|connect))/.test(message)) {
        return { category: 'security' }
    }
    const details = diagnosticMessageFields(message)
    return { category: details['errorCode'] ? 'angular' : 'other', ...details }
}

export function observeWindow(win: BrowserWindow) {
    const log = createMainLogger('electron')
    const window = 'main'
    win.on('unresponsive', () => log.warn('renderer.unresponsive', { window }))
    win.on('responsive', () => log.info('renderer.responsive', { window }))
    win.webContents.on('render-process-gone', (_event, details) =>
        log.errorEvent('renderer.process-gone', {
            window,
            reason: details.reason,
            exitCode: details.exitCode,
        }),
    )
    const seen = new Map<string, { count: number; timer: ReturnType<typeof setTimeout>; flush: () => void }>()
    const drain = () => {
        for (const entry of seen.values()) {
            clearTimeout(entry.timer)
            entry.flush()
        }
    }
    windowDrains.add(drain)
    win.once('closed', () => {
        windowDrains.delete(drain)
        drain()
    })
    function report(fields: DiagnosticFields, level: 'warn' | 'error', repeated: number) {
        writeDiagnosticEntry(
            diagnosticEntry(level, 'chromium', 'renderer.console', { window, ...fields, repeated }),
            'renderer',
        )
    }
    win.webContents.on('console-message', ({ level, message, sourceId, lineNumber }) => {
        const method = level === 'warning' ? 'warn' : level
        console[method]('[renderer]', message)
        if (level !== 'warning' && level !== 'error') return
        const fields = consoleFields(message)
        if (!fields) return
        const script = diagnosticScript(sourceId)
        if (script) {
            fields['script'] = script
            fields['lineNumber'] = lineNumber
        }
        // Cap distinct locations per burst as well as messages per category.
        const key = level + JSON.stringify(fields)
        const previous = seen.get(key)
        if (previous) {
            previous.count++
            return
        }
        if (seen.size >= 32) return
        const severity = level === 'error' ? 'error' : 'warn'
        report(fields, severity, 0)
        const flush = () => {
            const count = seen.get(key)?.count
            seen.delete(key)
            if (count) report(fields, severity, count)
        }
        seen.set(key, { count: 0, timer: setTimeout(flush, 5000), flush })
    })
}
