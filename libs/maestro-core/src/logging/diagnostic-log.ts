import { z } from 'zod'
import { metadataErrorCodes } from '../schemas/metadata.schema'

export type DiagnosticFields = Record<string, string | number | boolean | null>
const level = z.enum(['debug', 'info', 'warn', 'error'])
export type DiagnosticLevel = z.infer<typeof level>
const timestamp = z.number().int().min(0).max(8640000000000000)
const scalar = z.union([z.number(), z.string().max(2048), z.boolean(), z.null()])
const fields = z
    .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,47}$/), scalar)
    .refine(value => Object.keys(value).length <= 32)

export const rendererEvents = [
    'renderer.ready',
    'renderer.bootstrap.failed',
    'renderer.exception',
    'renderer.rejection',
    'angular.unhandled-error',
    'window.minimize.failed',
    'window.maximize-toggle.failed',
    'window.close.failed',
    'library.scan-status.load.failed',
    'library.folders.save.failed',
    'library.scan.start.failed',
    'library.import.start.failed',
    'feed.auto-import.trigger-failed',
    'feed.manual-import.trigger-failed',
    'feed.items.duplicate',
    'feed.page.failed',
    'feed.retry',
    'feed.retry.failed',
    'feed.preview.failed',
    'feed.view.failed',
    'feed.release.missing-stream',
    'feed.release.missing-url',
    'feed.release.open-url.failed',
    'feed.track.parent-missing',
    'feed.track.element-missing',
    'audio.media.failed',
    'audio.source.selected',
    'audio.play.failed',
    'audio.interrupted',
] as const

export const rendererDiagnosticSchema = z.strictObject({
    level,
    time: timestamp,
    event: z.enum(rendererEvents),
    scope: z.enum([
        'app',
        'bootstrap',
        'angular',
        'audio-player',
        'feed',
        'library',
        'library-import',
        'apple-mail-settings',
        'library-settings',
    ]),
    fields,
})

export interface DiagnosticEntry {
    time: number
    level: DiagnosticLevel
    event: string
    scope: string
    fields: DiagnosticFields
}

export const recordSchema = z.strictObject({
    v: z.literal(1),
    sessionId: z.uuid(),
    seq: z.number().int().positive(),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]{1,48})?$/),
    revision: z
        .string()
        .regex(/^[a-f0-9]{40}(?:-dirty)?$/)
        .optional(),
    time: timestamp,
    observed: timestamp,
    level,
    source: z.enum(['main', 'renderer', 'worker']),
    event: z
        .string()
        .max(96)
        .regex(/^[a-z][a-z0-9.-]*$/),
    scope: z
        .string()
        .max(48)
        .regex(/^[a-z][a-z-]*$/),
    fields,
})
export type DiagnosticRecord = z.infer<typeof recordSchema>

// Recheck at every boundary, including IPC and file reads. Free text can contain
// mailbox names, SQL or request bodies even if it looks like an ordinary sentence.
const messages = new Set([
    'Value must be 0 or greater and less or equal to max',
    'max must be greater than 0',
    'Maximum call stack size exceeded',
    'Invalid time value',
    'Invalid array length',
    'Invalid URL',
    'Unexpected end of JSON input',
    'Cannot read properties of undefined',
    'Cannot read properties of null',
    'Cannot convert undefined or null to object',
    'Failed to fetch',
    'fetch failed',
    'Load failed',
    'The operation was aborted.',
    'The element has no supported sources.',
    'Desktop API is unavailable',
    'Unexpected batch event during metadata read',
    'Library scan service is shutting down',
    'No tralbum data found',
    'Database not initialized. Call initialize() first.',
    'Content Security Policy blocked a blob worker',
    'Content Security Policy blocked a worker',
    'Content Security Policy violation',
    'Failed to load resource',
])

export function diagnosticMessageFields(message: string): DiagnosticFields {
    if (!message) return {}
    if (messages.has(message)) return { errorMessage: message }
    const angular = /^(NG\d{4,5})(?::|$)/.exec(message)
    if (angular?.[1]) return { errorCode: angular[1] }
    const property = /^(Cannot read properties of (?:undefined|null)) \(reading /.exec(message)
    if (property?.[1]) return { errorMessage: property[1] }
    return { messageRedacted: true }
}

// Stack traces may contain full paths, query strings and even user-controlled
// function names. Only retain generated bundle names at known app locations.
const rendererBundle = /(?:main|polyfills|chunk)(?:-[\w-]{8})?\.js/
const electronBundle = /(?:main(?:\.preload)?|\d{1,5})\.js/
const bundle = new RegExp(`(?:${rendererBundle.source}|${electronBundle.source})`)
const frame = new RegExp(`at (?:vite-client|\\[code\\]|${bundle.source}):\\d{1,9}:\\d{1,9}`)
const stackPattern = new RegExp(`^${frame.source}(?:\\n${frame.source}){0,15}$`)
const rendererScript = new RegExp(
    `^(?:release-maestro://app|http://localhost:\\d{1,5})/(${rendererBundle.source})(?:[?#].*)?$`,
)
const electronScript = new RegExp(
    `(?:^|[/\\\\])maestro-electron(?:-development|-e2e)?[/\\\\](${electronBundle.source})$`,
)

export function diagnosticScript(source: string): string | undefined {
    if (/^http:\/\/localhost:\d{1,5}\/@vite\/client(?:\?|$)/.test(source)) return 'vite-client'
    return rendererScript.exec(source)?.[1] ?? electronScript.exec(source)?.[1]
}

function stackFrame(line: string): string[] {
    const match = /^\s+at (.+):(\d{1,9}):(\d{1,9})\)?$/.exec(line)
    if (!match?.[1]) return []
    // Parse coordinates first. The installation directory can itself contain parentheses.
    const source = match[1].replace(/^.*? \(/, '').replace(/^async /, '')
    const script = diagnosticScript(source) ?? '[code]'
    return [`at ${script}:${match[2]}:${match[3]}`]
}

const counts = new Set([
    'count',
    'folderCount',
    'attempt',
    'pid',
    'exitCode',
    'lineLength',
    'lineNumber',
    'pendingRequests',
    'timeoutMs',
    'durationMs',
    'scanId',
    'discovered',
    'imported',
    'failedFiles',
    'unavailableFolders',
    'new',
    'changed',
    'unchanged',
    'missing',
    'refreshTotal',
    'artworkOnly',
    'coverFailureCount',
    'discoveryFailureCount',
    'readFailureCount',
    'moves',
    'processed',
    'total',
    'unrecognized',
    'purchaseEmailsWithoutLinks',
    'queueWaitMs',
    'startsLastMinute',
    'startsLastFiveMinutes',
    'windowStarts',
    'newlyImported',
    'skipped',
    'dropped',
    'repeated',
    'status',
    'httpStatus',
    'playbackId',
    'errorCode',
    'storedAlbums',
    'parentAlbums',
    'unresolved',
    'retryAfterMs',
    'queued',
    'chainId',
    'hop',
    'windowLimit',
    'backgroundIntervalMs',
    'backgroundLimit',
    'cooldownUntil',
    'activeBackground',
    'epoch',
    'exported',
])
const providerNames =
    /^(?:DatabaseClient|SettingsBackendService|EmailBackendRepository|FeedBackendRepository|BandcampHttpClient|BandcampApiBackendService|WebScrapingService|FeedBackendService|EmailImportService|SidecarProcessService|MetadataBackendService|LibraryBackendRepository|LibraryBrowseRepository|LibraryBackendService|LibraryFoldersService|LibraryScanService)$/
const options: Record<string, RegExp> = {
    provider: providerNames,
    step: new RegExp(
        `^(?:flushing diagnostics|loading the DI container|running global cleanup|destroying '${providerNames.source.slice(1, -1)}'|waiting for '${providerNames.source.slice(1, -1)}' to initialize)$`,
    ),
    trigger: /^(auto|startup|manual|debug|onboarding)$/,
    outcome: /^(completed|cancelled|failed)$/,
    platform: /^(darwin|win32|linux)$/,
    mode: /^(browser|desktop)$/,
    window: /^(main|diagnostics)$/,
    signal: /^(none|SIG[A-Z]{1,8})$/,
    reason: /^(clean-exit|abnormal-exit|killed|crashed|oom|launch-failed|integrity-failure|unknown|idle|success|rate-limit)$/,
    errorName:
        /^(Unknown|Error|AppleMailExportError|TypeError|RangeError|SyntaxError|ReferenceError|AbortError|DOMException|NotAllowedError|NotSupportedError|TimeoutError)$/,
    errorCode: new RegExp(
        `^(${metadataErrorCodes.join('|')}|NG\\d{4,5}|EACCES|EIO|ENOENT|ENOSPC|EPERM|EBUSY|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ETIMEDOUT|EPIPE|SCAN_ERROR|APPLE_MAIL_EXPORT_FAILED|SQLITE_[A-Z_]{1,24})$`,
    ),
    method: /^(ping|cancel|scan|prescan|read_file|write_tags|read_files)$/,
    exportMode: /^(full|incremental)$/,
    purpose: /^(feed|import|preview)$/,
    category: /^(angular|security|resource|deprecated|media|other)$/,
    urlId: /^[0-9a-f]{32}$/,
    errorStack: stackPattern,
    script: new RegExp(`^(?:vite-client|${bundle.source})$`),
}
const ids = new Set(['importId', 'requestId', 'itemId', 'playbackId'])
export function diagnosticFields(input: DiagnosticFields): DiagnosticFields {
    const safe: DiagnosticFields = {}
    for (const [key, value] of Object.entries(input).slice(0, 32)) {
        if (typeof value === 'number' && counts.has(key) && Number.isFinite(value)) safe[key] = value
        if (
            typeof value === 'boolean' &&
            [
                'packaged',
                'newDatabase',
                'timedOut',
                'retry',
                'restored',
                'cacheHit',
                'messageRedacted',
            ].includes(key)
        )
            safe[key] = value
        if (typeof value !== 'string' || value.length > (key === 'errorStack' ? 1024 : 512)) continue
        if (key === 'errorMessage' && messages.has(value)) safe[key] = value
        if (
            ids.has(key)
                ? z.uuid().safeParse(value).success
                : Object.hasOwn(options, key) && options[key]?.test(value)
        )
            safe[key] = value
    }
    return safe
}

export function diagnosticErrorSummary(error: unknown): DiagnosticFields {
    try {
        if (typeof error === 'string') return { errorName: 'Unknown', ...diagnosticMessageFields(error) }
        if (error instanceof Error || error instanceof DOMException) {
            // Fetch wraps transport errors in TypeError. Only the known code can
            // cross the diagnostics boundary, never the cause or its message.
            const source = 'code' in error ? error : error.cause
            const code = source && typeof source === 'object' && 'code' in source ? source.code : null
            return diagnosticFields({
                errorName: error.name,
                ...diagnosticMessageFields(error.message),
                ...(typeof code === 'string' ? { errorCode: code } : {}),
                ...('exitCode' in error && typeof error.exitCode === 'number'
                    ? { exitCode: error.exitCode }
                    : {}),
            })
        }
    } catch {
        /* Even error accessors can throw. */
    }
    return { errorName: 'Unknown' }
}

export function diagnosticEntry(
    level: DiagnosticLevel,
    scope: string,
    event: string,
    fields: DiagnosticFields = {},
    error?: unknown,
    time = Date.now(),
): DiagnosticEntry {
    let details: DiagnosticFields = {}
    if (error !== undefined) {
        details = diagnosticErrorSummary(error)
        try {
            if (error instanceof Error && typeof error.stack === 'string') {
                const frames = error.stack.slice(0, 8192).split('\n').slice(1, 17).flatMap(stackFrame)
                if (frames.length) details['errorStack'] = frames.join('\n')
            }
        } catch {
            /* The error type still identifies the failure. */
        }
    }
    return { time, level, scope, event, fields: diagnosticFields({ ...details, ...fields }) }
}
