import { ApplicationError } from '@release-maestro/core'
import { execFile, spawn } from 'child_process'
import { app } from 'electron'
import * as fs from 'fs/promises'
import { join } from 'path'
import { createInterface } from 'readline'
import { Observable, Subject } from 'rxjs'
import { Email, EmailImportStreamPacket, emailSchema } from '@release-maestro/core'
import { appPaths } from '../../app-env'
import type { EmailImporterPlugin, WaitForEmailCapacity } from './email.backend.repository'
import { createMainLogger } from '../../logging/logger'

const log = createMainLogger('apple-mail')

const validateEmail = (data: unknown): Email | null => {
    const result = emailSchema.safeParse(data)
    return result.success ? result.data : null
}

/** Decodes with the MIME charset, or as UTF-8 when the runtime lacks it: Bandcamp links are ASCII. */
const decoderFor = (charset: string): TextDecoder => {
    try {
        return new TextDecoder(charset)
    } catch {
        return new TextDecoder()
    }
}

/**
 * Mail exports the raw MIME source, including transfer-encoded HTML. Decoding never throws: an email
 * it cannot decode would block the import checkpoint on every later import.
 */
const decodeAppleMailHtml = (source: string): string => {
    const lines = source.replace(/\r\n/g, '\n').split('\n')
    const logicalLines: { text: string; start: number }[] = []
    lines.forEach((line, start) => {
        const previous = logicalLines.at(-1)
        if (previous && /^[ \t]/.test(line)) {
            previous.text += ` ${line.trim()}`
        } else {
            logicalLines.push({ text: line, start })
        }
    })
    const htmlHeaderIndex =
        logicalLines.find(line => /^Content-Type:\s*text\/html\b/i.test(line.text))?.start ?? -1
    if (htmlHeaderIndex === -1) return source.trim()

    let headersStart = htmlHeaderIndex
    while (headersStart > 0 && lines[headersStart - 1] !== '') headersStart--
    const headersEnd = lines.findIndex((line, index) => index > htmlHeaderIndex && line === '')
    if (headersEnd === -1) return source.trim()
    const headers = logicalLines
        .filter(line => line.start >= headersStart && line.start < headersEnd)
        .map(line => line.text)
        .join('\n')
    const boundary = lines
        .slice(0, htmlHeaderIndex)
        .reverse()
        .find(line => line.startsWith('--'))
    const bodyEnd = boundary
        ? lines.findIndex(
              (line, index) => index > headersEnd && (line === boundary || line === `${boundary}--`),
          )
        : -1
    const body = lines.slice(headersEnd + 1, bodyEnd === -1 ? undefined : bodyEnd).join('\n')
    const encoding = headers.match(/^Content-Transfer-Encoding:\s*(\S+)/im)?.[1]?.toLowerCase()
    const charset = headers.match(/charset="?([^";\s]+)/i)?.[1] ?? 'utf-8'

    if (encoding === 'base64') {
        return decoderFor(charset).decode(Buffer.from(body, 'base64')).trim()
    }
    if (encoding === 'quoted-printable') {
        // Latin-1 preserves each decoded =XX byte until TextDecoder applies the MIME charset.
        const bytes = Buffer.from(
            body
                .replace(/=\n/g, '')
                .replace(/=([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
            'latin1',
        )
        return decoderFor(charset).decode(bytes).trim()
    }
    return body.trim()
}

const parseAppleMailFile = (dataFileContents: string, htmlFileContents: string): Email | null => {
    const data: Record<string, unknown> = {
        vendor: 'APPLE_MAIL',
    }
    const [frontMatter, plainTextBody] = dataFileContents.split(
        '==========================================\n==========================================',
    )
    data.plainBody = plainTextBody?.trim() || ''
    data.htmlBody = decodeAppleMailHtml(htmlFileContents)

    for (const line of frontMatter?.trim().split('\n') || []) {
        const key = line.match(/^(\w+): /)?.[1]
        if (!key) continue

        const value = line.replace(/^\w+: /, '').trim()
        data[key] = value

        if (value == 'false') {
            data[key] = false
        } else if (value == 'true') {
            data[key] = true
        }
    }

    return validateEmail(data)
}

const padTwoDigits = (value: number) => String(value).padStart(2, '0')

/** The local `YYYY-MM-DDTHH:MM:SS` form the export script writes `dateReceived` in and reads back. */
export const formatAppleScriptDate = (date: Date): string =>
    `${date.getFullYear()}-${padTwoDigits(date.getMonth() + 1)}-${padTwoDigits(date.getDate())}` +
    `T${padTwoDigits(date.getHours())}:${padTwoDigits(date.getMinutes())}:${padTwoDigits(date.getSeconds())}`

class AppleMailExportError extends Error {
    readonly code = 'APPLE_MAIL_EXPORT_FAILED'

    constructor(
        message: string,
        readonly exitCode: number | null,
    ) {
        super(message)
        this.name = 'AppleMailExportError'
    }
}

const toExportError = (exitCode: number | null, unhandledOutput: string[]): Error => {
    const mailError = unhandledOutput
        .map(line => line.match(/Mail got an error: (.+)/)?.[1])
        .find(message => message !== undefined)

    return new AppleMailExportError(
        `[AppleMailImporter] ${mailError ?? unhandledOutput.at(-1) ?? `osascript exited with code ${exitCode}`}`,
        exitCode,
    )
}

const runAppleScript = (source: string): Promise<string> =>
    new Promise((resolve, reject) => {
        execFile('osascript', ['-e', source], (error, stdout) =>
            error ? reject(error) : resolve(stdout.trim()),
        )
    })

/** Errs towards "running": quitting a Mail the user opened would be worse than leaving ours open. */
const isMailRunning = (): Promise<boolean> =>
    runAppleScript('application "Mail" is running').then(
        output => output !== 'false',
        error => {
            log.error('apple-mail.running-check.failed', error)
            return true
        },
    )

const quitMail = (): Promise<void> =>
    runAppleScript('if application "Mail" is running then tell application "Mail" to quit').then(
        () => undefined,
        error => log.error('apple-mail.quit.failed', error),
    )

export class AppleMailRepository implements EmailImporterPlugin {
    loadEmails(
        abortSignal: AbortSignal,
        mailboxName: string | null,
        receivedSince: Date | null,
        waitForCapacity?: WaitForEmailCapacity,
    ): Observable<EmailImportStreamPacket> {
        const result$ = new Subject<EmailImportStreamPacket>()

        if (!mailboxName) {
            result$.error(
                new ApplicationError(
                    'MAILBOX_NOT_CONFIGURED',
                    '[AppleMailImporter] Mailbox name is not set in settings',
                ),
            )
            return result$
        }

        const appleScriptPath = join(appPaths.resources, 'apple-scripts', 'export-emails.applescript')

        void Promise.all([fs.mkdtemp(join(app.getPath('temp'), 'apple-mail-export-')), isMailRunning()]).then(
            ([exportPath, wasMailRunning]) => {
                const args = [appleScriptPath, mailboxName, exportPath]
                if (receivedSince) args.push(formatAppleScriptDate(receivedSince))

                // spawn rather than exec: exec buffers all output and kills the export past 1 MB of it
                const childProcess = spawn('osascript', args, { signal: abortSignal })

                // Handle success and skipped-message packets in order before completing, so the
                // consumer knows whether this pass covered every message.
                let handledLines = Promise.resolve()
                let lineFailure: Error | null = null
                const unhandledOutput: string[] = []
                createInterface({ input: childProcess.stderr }).on('line', line => {
                    handledLines = handledLines
                        .then(async () => {
                            if (abortSignal.aborted) return
                            await waitForCapacity?.()
                            return this.handleExportLine(line, result$, unhandledOutput, abortSignal)
                        })
                        .catch((error: unknown) => {
                            log.error('apple-mail.export-line.failed', error)
                            lineFailure ??= error instanceof Error ? error : new Error(String(error))
                        })
                })
                // Drain script output. It can contain message text and must not enter diagnostics.
                childProcess.stdout.resume()

                let isSettled = false
                /** `getError` runs once every line is handled, so it sees all of the script's output. */
                const settle = (getError: () => Error | null) => {
                    if (isSettled) return
                    isSettled = true

                    // The script is done with Mail. Reading its files may still wait for Bandcamp,
                    // so close Mail now if we opened it and let both finish before another import.
                    void Promise.all([handledLines, wasMailRunning ? undefined : quitMail()]).then(() => {
                        const error = getError() ?? lineFailure

                        // An aborted export completes rather than errors: the user asked it to stop
                        if (error && !abortSignal.aborted) {
                            log.error('apple-mail.export.failed', error)
                            result$.error(error)
                        } else {
                            result$.complete()
                        }

                        fs.rm(exportPath, { recursive: true }).catch(err => {
                            log.error('apple-mail.export-cleanup.failed', err)
                        })
                    })
                }

                let spawnError: Error | null = null
                childProcess.on('error', error => {
                    spawnError = error
                    // A process that never started emits no 'close' to wait for
                    if (childProcess.pid === undefined) settle(() => error)
                })
                childProcess.on('close', exitCode => {
                    settle(
                        () =>
                            spawnError ?? (exitCode === 0 ? null : toExportError(exitCode, unhandledOutput)),
                    )
                })
            },
            error => {
                result$.error(error)
            },
        )

        return result$
    }

    private async handleExportLine(
        line: string,
        result$: Subject<EmailImportStreamPacket>,
        unhandledOutput: string[],
        abortSignal: AbortSignal,
    ): Promise<void> {
        if (abortSignal.aborted) return
        const match = line.match(/^(Processed|Failed) email (\d+)\/(\d+): (.*)$/)
        if (!match) {
            log.warn('apple-mail.script-output.unrecognized', { lineLength: line.length })
            unhandledOutput.push(line)
            return
        }

        const [, outcome, current, total, filePath] = match
        const progress = { current: Number(current), total: Number(total) }
        if (outcome === 'Failed' || !filePath) {
            result$.next({ ...progress, email: null, skipReason: 'scriptFailures' })
            return
        }

        let skipReason: EmailImportStreamPacket['skipReason'] = 'dataReadFailures'
        for (let attempt = 1; attempt <= 3; attempt++) {
            if (abortSignal.aborted) return
            try {
                // Even a message without HTML has an empty .html file. Missing or unreadable HTML
                // therefore means an incomplete export, rather than a valid empty body.
                const [data, html] = await Promise.allSettled([
                    fs.readFile(filePath, 'utf-8'),
                    fs.readFile(filePath.replace(/\.txt$/, '.html'), 'utf-8'),
                ])
                if (abortSignal.aborted) return
                if (data.status === 'rejected') {
                    skipReason = 'dataReadFailures'
                    continue
                }
                if (html.status === 'rejected') {
                    skipReason = html.reason?.code === 'ENOENT' ? 'missingHtml' : 'htmlReadFailures'
                    continue
                }
                const email = parseAppleMailFile(data.value, html.value)
                if (email) {
                    result$.next({ ...progress, email })
                    return
                }
            } catch {
                // A decoder may throw on invalid input. Never log the exported data.
            }
            skipReason = 'invalidEmails'
        }
        if (!abortSignal.aborted) result$.next({ ...progress, email: null, skipReason })
    }
}
