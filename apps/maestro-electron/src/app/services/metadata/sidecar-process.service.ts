import { ApplicationError } from '@release-maestro/core'
import { z } from 'zod'
import { ChildProcessWithoutNullStreams, spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { createInterface, Interface } from 'readline'
import {
    diagnosticEntry,
    MetadataEvent,
    MetadataMethod,
    MetadataRequest,
    MetadataResponse,
    MetadataWorkerMessage,
} from '@release-maestro/core'
import { PROVIDER_DESTROY } from '../../utils/dependency-injection.util'
import {
    createMainLogger,
    scanContext,
    isDebugLoggingEnabled,
    writeDiagnosticEntry,
} from '../../logging/logger'

const workerDiagnostic = z.strictObject({
    level: z.enum(['info', 'debug', 'warn', 'error']),
    event: z.enum([
        'engine.started',
        'engine.panic',
        'metadata.cover-art.unsupported',
        'engine.unknown-argument',
        'protocol.serialize-failed',
        'protocol.stdin-read-failed',
        'protocol.request-received',
        'metadata.cover-art.cache-dir-failed',
    ]),
    time: z.number().int().nonnegative(),
    requestId: z.uuid().nullable(),
    module: z.string().optional(),
    lineNumber: z.number().int().nonnegative().optional(),
    columnNumber: z.number().int().nonnegative().optional(),
})
const log = createMainLogger('metadata-worker')

type EventListener = (event: MetadataEvent) => void

interface PendingRequest {
    scanId: number | null
    method: MetadataMethod
    resolve: (response: MetadataResponse) => void
    reject: (error: Error) => void
    onEvent?: EventListener
}

/**
 * Manages the long-lived `metadata-engine` Rust worker process and the JSON Lines
 * protocol over its stdio:
 * - stdin  ← requests (one compact JSON object per line)
 * - stdout → responses / events (parsed line-by-line, correlated by request id)
 * - stderr → structured diagnostic logs (written by the main process)
 *
 * The worker handles one operation at a time; this class simply correlates each
 * response/event back to its originating request id. The process is spawned lazily
 * and respawned on the next request if it has exited.
 */
export class SidecarProcessService {
    private process: ChildProcessWithoutNullStreams | null = null
    private readline: Interface | null = null
    private readonly pending = new Map<string, PendingRequest>()

    // stdout and stderr drain independently. A successful response may arrive
    // before its cover cache warning. Retain only IDs, never the callbacks.
    private readonly recentScans = new Map<string, number>()

    constructor(private readonly binaryPath: string) {}

    private ensureStarted(): ChildProcessWithoutNullStreams {
        if (
            this.process &&
            this.process.exitCode == null &&
            this.process.signalCode == null &&
            !this.process.killed
        ) {
            return this.process
        }

        // 'exit' can precede 'close'. A new request may arrive while the old
        // streams still drain, so settle its requests before replacing the child.
        if (this.process) {
            this.handleExit(this.process, new Error('metadata-engine exited before its streams closed'))
        }

        const child = spawn(
            this.binaryPath,
            ['--jsonl', '--log-level', isDebugLoggingEnabled() ? 'debug' : 'info'],
            { stdio: ['pipe', 'pipe', 'pipe'] },
        )
        this.process = child
        log.info('worker.started', { pid: child.pid ?? 0 })

        this.readline = createInterface({ input: child.stdout })
        this.readline.on('line', line => this.handleLine(line))

        // A dying worker can still have a panic buffered while its replacement starts.
        // Leave this process's stderr reader alive until its own pipe ends.
        createInterface({ input: child.stderr }).on('line', line => this.handleStderrLine(line, child.pid))

        // A write to a closed pipe also emits an error on stdin, independently of its callback.
        child.stdin.on('error', error => {
            if (this.process !== child) return
            this.handleExit(child, error)
            child.kill()
        })
        child.on('error', error => {
            log.error('worker.process.error', error)
            this.handleExit(
                child,
                new Error(`metadata-engine failed to start: ${error.message}`, { cause: error }),
            )
        })
        child.on('close', (code, signal) => {
            // Report the old worker even when another request has already replaced it.
            // Only handleExit may settle requests, and it checks the child's identity.
            const fields = { pid: child.pid ?? 0, exitCode: code ?? -1, signal: signal ?? 'none' }
            if (code === 0 || (child.killed && signal === 'SIGTERM')) log.info('worker.exited', fields)
            else log.warn('worker.exited', fields)
            this.handleExit(
                child,
                new Error(`metadata-engine exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
            )
        })

        return child
    }

    private handleStderrLine(line: string, pid: number | undefined): void {
        if (!line.trim()) return
        try {
            const record: unknown = JSON.parse(line)
            const parsed = workerDiagnostic.safeParse(record)
            if (parsed.success) {
                const { level, event, time, requestId, ...location } = parsed.data
                writeDiagnosticEntry(
                    diagnosticEntry(
                        level,
                        'metadata-worker',
                        event,
                        {
                            ...(event === 'engine.panic' ? location : {}),
                            pid: pid ?? null,
                            requestId,
                            scanId: requestId
                                ? (this.pending.get(requestId)?.scanId ??
                                  this.recentScans.get(requestId) ??
                                  null)
                                : null,
                        },
                        undefined,
                        time,
                    ),
                    'worker',
                )
                return
            }
        } catch {
            // The default Rust panic hook also writes the original payload and backtrace.
        }
        console.error('[worker]', line)
        const category = line.includes('panicked at')
            ? 'panic'
            : /memory allocation .* failed|out of memory/i.test(line)
              ? 'memory'
              : /stack overflow/i.test(line)
                ? 'stack'
                : /dyld|shared librar|symbol not found/i.test(line)
                  ? 'loader'
                  : 'other'
        log.warn('worker.stderr.unstructured', { category, lineLength: line.length, pid: pid ?? null })
    }

    private handleLine(line: string): void {
        const trimmed = line.trim()
        if (!trimmed) return

        let message: MetadataWorkerMessage
        try {
            message = JSON.parse(trimmed) as MetadataWorkerMessage
        } catch {
            log.error(
                'worker.protocol.invalid-json',
                new ApplicationError('INVALID_WORKER_JSON', 'Invalid worker protocol JSON'),
                {
                    lineLength: trimmed.length,
                },
            )
            return
        }

        if (message.type == 'event') {
            this.pending.get(message.requestId)?.onEvent?.(message)
            return
        }

        if (message.type == 'response') {
            const pending = this.pending.get(message.id)
            if (!pending) return
            this.pending.delete(message.id)
            if (pending.scanId !== null) {
                this.recentScans.set(message.id, pending.scanId)
                const oldest = this.recentScans.keys().next()
                if (this.recentScans.size > 64 && !oldest.done) this.recentScans.delete(oldest.value)
            }
            if (!message.ok) {
                const fields = {
                    errorCode: message.error?.code ?? null,
                    requestId: message.id,
                    method: pending.method,
                    scanId: pending.scanId,
                }
                if (fields.errorCode === 'CANCELLED') log.info('worker.request.cancelled', fields)
                else log.warn('worker.request.failed', fields)
            }
            pending.resolve(message)
        }
    }

    private handleExit(child: ChildProcessWithoutNullStreams, error: Error): void {
        if (this.process !== child) return
        this.readline?.close()
        this.readline = null
        this.process = null
        this.recentScans.clear()

        if (this.pending.size === 0) return

        // Fail any in-flight requests so callers don't hang forever.
        for (const [requestId, pending] of this.pending) {
            log.error('worker.request.interrupted', error, {
                requestId,
                method: pending.method,
                scanId: pending.scanId,
            })
            pending.reject(error)
        }
        this.pending.clear()
    }

    /**
     * Sends a request and resolves with the worker's terminal response. Optional
     * `onEvent` receives any events emitted before the terminal response. The
     * generated request `id` is returned so the caller can issue a `cancel`.
     */
    startRequest<TResult>(
        method: MetadataMethod,
        params: unknown,
        onEvent?: EventListener,
    ): { id: string; done: Promise<MetadataResponse<TResult>> } {
        const id = randomUUID()
        const scanId = scanContext.getStore() ?? null
        const done = new Promise<MetadataResponse<TResult>>((resolve, reject) => {
            let child: ChildProcessWithoutNullStreams
            try {
                child = this.ensureStarted()
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)))
                return
            }

            this.pending.set(id, {
                scanId,
                method,
                resolve: resolve as (response: MetadataResponse) => void,
                reject,
                onEvent,
            })

            log.debug('worker.request.started', { requestId: id, method, scanId })
            const request: MetadataRequest = { type: 'request', id, method, params }
            child.stdin.write(`${JSON.stringify(request)}\n`, error => {
                if (error) {
                    if (this.pending.delete(id))
                        log.error('worker.request.write-failed', error, { requestId: id, method, scanId })
                    reject(error)
                }
            })
        })

        return { id, done }
    }

    /** Convenience for one-shot requests with no streamed events. */
    send<TResult>(method: MetadataMethod, params: unknown): Promise<MetadataResponse<TResult>> {
        return this.startRequest<TResult>(method, params).done
    }

    stop(): void {
        const child = this.process
        if (!child) return
        this.handleExit(child, new Error('metadata-engine is shutting down'))

        // Closing stdin lets the worker drain and exit cleanly.
        child.stdin.end()
        child.kill()
    }

    [PROVIDER_DESTROY](): void {
        this.stop()
    }
}
