import { diagnosticEntry } from '@release-maestro/core'
import type { BrowserWindow } from 'electron'
import { createMainLogger, writeDiagnosticEntry } from './logger'

/** Chromium receives the app's own console output too. Only classify known platform
 * warnings, and never forward the console text, source URL or page data. */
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
    const seen = new Map<string, { time: number; count: number }>()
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
        const now = Date.now()
        const previous = seen.get(category)
        if (previous && now - previous.time < 5000) {
            previous.count++
            return
        }
        seen.set(category, { time: now, count: 0 })
        report(category, level === 'error' ? 'error' : 'warn', previous?.count ?? 0)
    })
}
