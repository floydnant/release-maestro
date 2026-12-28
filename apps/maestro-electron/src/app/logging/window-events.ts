import { diagnosticEntry } from '@release-maestro/core'
import type { BrowserWindow } from 'electron'
import { createMainLogger, writeDiagnosticEntry } from './logger'

const windowDrains = new Set<() => void>()

export function flushWindowWarnings() {
    for (const drain of windowDrains) drain()
}

/** Chromium receives the app's own console output too. Only classify known platform
 * warnings, and never forward the console text, source URL or page data. */
export function observeWindow(win: BrowserWindow, window: 'main' | 'diagnostics' = 'main') {
    const log = createMainLogger('electron')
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
    function report(category: string, level: 'warn' | 'error', repeated: number) {
        writeDiagnosticEntry(
            diagnosticEntry(level, 'chromium', 'renderer.console', { window, category, repeated }),
            'renderer',
        )
    }
    win.webContents.on('console-message', ({ level, message }) => {
        if (level !== 'warning' && level !== 'error') return
        const category = /^NG\d+:/.test(message)
            ? 'angular'
            : /^Failed to load resource:/.test(message)
              ? 'resource'
              : /^\[Deprecation\]/.test(message)
                ? 'deprecated'
                : /^(Electron Security Warning|Refused to (load|execute|connect))/.test(message)
                  ? 'security'
                  : null
        if (!category) return
        const key = level + category
        const previous = seen.get(key)
        if (previous) {
            previous.count++
            return
        }
        const severity = level === 'error' ? 'error' : 'warn'
        report(category, severity, 0)
        const flush = () => {
            const count = seen.get(key)?.count
            seen.delete(key)
            if (count) report(category, severity, count)
        }
        seen.set(key, { count: 0, timer: setTimeout(flush, 5000), flush })
    })
}
