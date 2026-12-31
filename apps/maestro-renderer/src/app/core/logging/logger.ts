import {
    type DiagnosticFields,
    diagnosticEntry,
    type DiagnosticEntry,
    rendererDiagnosticSchema,
} from '@release-maestro/core'

function write(entry: DiagnosticEntry, error?: unknown): void {
    // Keep the original exception clickable in DevTools.
    console[entry.level](
        `[${entry.scope}] ${entry.event}`,
        entry.fields,
        ...(error === undefined ? [] : [error]),
    )
    try {
        if (!window.maestro) return
        let terminalStack: string | undefined
        try {
            if (error instanceof Error && typeof error.stack === 'string')
                terminalStack = error.stack.slice(0, 16384)
        } catch {
            /* An exception can have a throwing stack getter. */
        }
        const parsed = rendererDiagnosticSchema.safeParse(terminalStack ? { ...entry, terminalStack } : entry)
        if (parsed.success) void window.maestro.logDiagnostic(parsed.data).catch(() => undefined)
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
        warn: (event: string, fields?: DiagnosticFields, error?: unknown) =>
            write(diagnosticEntry('warn', scope, event, fields, error), error),
        error: (event: string, error: unknown, fields?: DiagnosticFields) =>
            write(diagnosticEntry('error', scope, event, fields, error), error),
    }
}
