import {
    type DiagnosticFields,
    diagnosticEntry,
    type DiagnosticEntry,
    rendererDiagnosticSchema,
} from '@release-maestro/core'

function write(entry: DiagnosticEntry, error?: unknown): void {
    // Keep clickable exceptions local to DevTools. Only the safe entry crosses IPC.
    console[entry.level](
        `[${entry.scope}] ${entry.event}`,
        entry.fields,
        ...(error === undefined ? [] : [error]),
    )
    try {
        const desktop = window.diagnostics ?? window.maestro
        if (!desktop) return
        const parsed = rendererDiagnosticSchema.safeParse(entry)
        if (parsed.success) void desktop.logDiagnostic(parsed.data).catch(() => undefined)
    } catch {
        /* The preload may have gone away during teardown. */
    }
}

export function createRendererLogger(scope: string) {
    return {
        debug: (event: string, fields?: DiagnosticFields) =>
            write(diagnosticEntry('debug', scope, event, fields)),
        info: (event: string, fields?: DiagnosticFields) =>
            write(diagnosticEntry('info', scope, event, fields)),
        warn: (event: string, fields?: DiagnosticFields) =>
            write(diagnosticEntry('warn', scope, event, fields)),
        error: (event: string, error: unknown, fields?: DiagnosticFields) =>
            write(diagnosticEntry('error', scope, event, fields, error), error),
    }
}
