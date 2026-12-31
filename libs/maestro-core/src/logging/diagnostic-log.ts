import { applicationErrorCodes } from '../base.exceptions'
import { exceptionText } from './exception-text'
import { z } from 'zod'
import { metadataErrorCodes } from '../schemas/metadata.schema'

export type DiagnosticFields = Record<string, string | number | boolean | null>
const level = z.enum(['debug', 'info', 'warn', 'error'])
export type DiagnosticLevel = z.infer<typeof level>
const timestamp = z.number().int().min(0).max(8640000000000000)
const scalar = z.union([z.number(), z.string().max(2048), z.boolean(), z.null()])
const fields = (limit: number) =>
    z
        .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,47}$/), scalar)
        .refine(value => Object.keys(value).length <= limit)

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
    fields: fields(32),
    // Transient only. Chromium's console-message flattens Error objects.
    terminalStack: z.string().max(16384).optional(),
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
    fields: fields(40),
})
export type DiagnosticRecord = z.infer<typeof recordSchema>

// Arbitrary browser console output may be mail, markup or data without any
// indication of its origin. Extract framework codes separately from exceptions.
export function diagnosticMessageFields(message: string): DiagnosticFields {
    const angular = /^(NG\d{4,5})(?::|$)/.exec(message)
    return angular?.[1] ? { errorCode: angular[1] } : { messageRedacted: true }
}

const rendererBundle = /(?:main|polyfills|chunk)(?:-[\w-]{8})?\.js/
const electronBundle = /(?:main(?:\.preload)?|\d{1,5})\.js/
const bundle = new RegExp(`(?:${rendererBundle.source}|${electronBundle.source})`)
const callable = /(?:async |new )?[a-zA-Z_$][\w$.]{0,62}/
const frame = new RegExp(
    `at (?:${callable.source} )?(?:vite-client|node|drizzle-orm|better-sqlite3|undici|\\[code\\]|${bundle.source}):\\d{1,9}:\\d{1,9}`,
)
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
    const dependency = /[/\\]node_modules[/\\](drizzle-orm|better-sqlite3|undici)[/\\]/.exec(source)?.[1]
    const script = diagnosticScript(source) ?? dependency ?? (source.startsWith('node:') ? 'node' : '[code]')
    const fn = script !== '[code]' && new RegExp(`^(${callable.source}) \\(`).exec(match[1])?.[1]
    return [`at ${fn ? fn + ' ' : ''}${script}:${match[2]}:${match[3]}`]
}

const counts = new Set([
    'count',
    'folderCount',
    'attempt',
    'pid',
    'exitCode',
    'lineLength',
    'lineNumber',
    'columnNumber',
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
    'scriptFailures',
    'dataReadFailures',
    'missingHtml',
    'htmlReadFailures',
    'invalidEmails',
    'redirectFallbacks',
    'malformedFallbacks',
    'permanentHttpFallbacks',
    'cacheHits',
    'foregroundLeases',
    'activeForeground',
    'budgetReadyAt',
    'feedStartsLastMinute',
    'importStartsLastMinute',
    'previewStartsLastMinute',
    'feedStartsLastFiveMinutes',
    'importStartsLastFiveMinutes',
    'previewStartsLastFiveMinutes',
    'feed429LastMinute',
    'import429LastMinute',
    'preview429LastMinute',
    'feed429LastFiveMinutes',
    'import429LastFiveMinutes',
    'preview429LastFiveMinutes',
])
const providerNames =
    /^(?:DatabaseClient|SettingsBackendService|EmailBackendRepository|FeedBackendRepository|BandcampHttpClient|BandcampApiBackendService|WebScrapingService|FeedBackendService|EmailImportService|SidecarProcessService|MetadataBackendService|LibraryBackendRepository|LibraryBrowseRepository|LibraryBackendService|LibraryFoldersService|LibraryScanService)$/
const options: Record<string, RegExp> = {
    channel: /^[a-z][a-z:-]{1,63}$/,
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
    errorName: /^(?:Unknown|(?:[A-Za-z][A-Za-z0-9_]{0,46})?(?:Error|Exception))$/,
    errorCode: new RegExp(
        `^(${metadataErrorCodes.join('|')}|NG\\d{4,5}|ERR_[A-Z_]{1,48}|EACCES|EROFS|EMFILE|ENOTDIR|EISDIR|ENFILE|EEXIST|ENOTEMPTY|EINTR|CERT_HAS_EXPIRED|EIO|ENOENT|ENOSPC|EPERM|EBUSY|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ETIMEDOUT|EPIPE|SCAN_ERROR|APPLE_MAIL_EXPORT_FAILED|SQLITE_[A-Z_]{1,24})$`,
    ),
    method: /^(ping|cancel|scan|prescan|read_file|write_tags|read_files)$/,
    exportMode: /^(full|incremental)$/,
    purpose: /^(feed|import|preview)$/,
    module: /^(?:[a-zA-Z_][\w-]{0,62}\.rs|unknown)$/,
    category: /^(angular|security|resource|deprecated|media|panic|memory|stack|loader|other)$/,
    urlId: /^[0-9a-f]{32}$/,
    errorStack: stackPattern,
    appCode: new RegExp(`^(${applicationErrorCodes.join('|')})$`),

    script: new RegExp(`^(?:vite-client|${bundle.source})$`),
}
const ids = new Set(['importId', 'requestId', 'itemId', 'playbackId'])
export function diagnosticFields(input: DiagnosticFields): DiagnosticFields {
    const safe: DiagnosticFields = {}
    for (const [key, value] of Object.entries(input).slice(0, 40)) {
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
            safe[key] = value || safe[key] === true
        if (typeof value !== 'string' || value.length > 2048) continue
        const field = key.replace(/^(?:cause|root)(?=Name$|Code$|Message$|Stack$)/, 'error')
        if (field === 'errorMessage') {
            const name = input[key.replace('Message', 'Name')]
            if (typeof name === 'string' && options['errorName']?.test(name)) {
                const result = exceptionText(value, name)
                if (result.errorMessage) safe[key] = result.errorMessage
                if (result.messageRedacted) safe['messageRedacted'] = true
            } else if (
                input['category'] &&
                /^(?:Content Security Policy (?:blocked a (?:blob )?worker|violation)|Failed to load resource)$/.test(
                    value,
                )
            )
                safe[key] = value
            continue
        }
        if (
            ids.has(key)
                ? z.uuid().safeParse(value).success
                : Object.hasOwn(options, field) && options[field]?.test(value)
        )
            safe[key] = value
    }
    return safe
}

function stackLocations(error: Error) {
    try {
        const { stack, message } = error
        if (!stack) return
        // Drizzle's multi-line SQL can be longer than the entire frame budget.
        // Discard the message before scanning, including any fake frames in it.
        const firstLine = stack.indexOf('\n')
        const start = message ? stack.indexOf(message) : -1
        const offset = start >= 0 && start < firstLine ? start + message.length : firstLine
        const frames = stack
            .slice(offset, offset + 16384)
            .split('\n')
            .slice(1, 17)
            .flatMap(stackFrame)
        return frames.length ? frames.join('\n') : undefined
    } catch {
        return undefined
    }
}

export function diagnosticErrorSummary(error: unknown): DiagnosticFields {
    const details: DiagnosticFields = { errorName: 'Unknown' }
    const seen = new Set<unknown>()
    for (const prefix of ['error', 'cause', 'root']) {
        if (seen.has(error) || error == null) break
        seen.add(error)
        try {
            if (typeof error === 'string') {
                details[prefix + 'Name'] = 'Unknown'
                const angular = /^(NG\d{4,5})(?::|$)/.exec(error)
                if (angular?.[1]) details[prefix + 'Code'] = angular[1]
                const text = exceptionText(error, 'Unknown')
                if (text.errorMessage) details[prefix + 'Message'] = text.errorMessage
                if (text.messageRedacted) details['messageRedacted'] = true
                break
            }
            if (typeof error !== 'object') break
            const code = 'code' in error ? error.code : null
            if (typeof code === 'string') {
                if (error instanceof Error) details[prefix + 'Code'] = code
                details['errorCode'] ??= code
            }
            if (!(error instanceof Error || error instanceof DOMException)) break
            const name = options['errorName']?.test(error.name) ? error.name : 'Unknown'
            details[prefix + 'Name'] = name
            if ('exitCode' in error && typeof error.exitCode === 'number')
                details['exitCode'] = error.exitCode
            if ('appCode' in error && typeof error.appCode === 'string') details['appCode'] ??= error.appCode
            const text = exceptionText(error.message, name)
            if (text.errorMessage) details[prefix + 'Message'] = text.errorMessage
            if (text.messageRedacted) details['messageRedacted'] = true
            const angular = /^(NG\d{4,5})(?::|$)/.exec(error.message)
            if (angular?.[1]) details[prefix + 'Code'] = angular[1]
            const frames = stackLocations(error)
            if (frames) details[prefix + 'Stack'] = frames
            error = error.cause
        } catch {
            break
        }
    }
    return diagnosticFields(details)
}

export function diagnosticEntry(
    level: DiagnosticLevel,
    scope: string,
    event: string,
    fields: DiagnosticFields = {},
    error?: unknown,
    time = Date.now(),
): DiagnosticEntry {
    const details = error === undefined ? {} : diagnosticErrorSummary(error)
    return { time, level, scope, event, fields: diagnosticFields({ ...details, ...fields }) }
}
