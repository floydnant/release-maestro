import { closeDiagnostics } from './diagnostics-window'
import { flushWindowWarnings } from './logging/window-events'
import { createMainLogger, flushLogging } from './logging/logger'

const log = createMainLogger('app-shutdown')
const SHUTDOWN_TIMEOUT_MS = 10_000

let cleanup: Promise<void> | null = null

/** Repeated quit requests share one teardown and one deadline. */
export function cleanupApplication(): Promise<void> {
    cleanup ??= waitForCleanup()
    return cleanup
}

async function waitForCleanup(): Promise<void> {
    log.info('app.cleanup.started')
    let step = 'loading the DI container'
    let timer: ReturnType<typeof setTimeout> | undefined
    // Give a stalled teardown a chance to leave evidence without doing blocking I/O at expiry.
    const warning = setTimeout(() => {
        log.warn('app.cleanup.stalled', { step, timeoutMs: SHUTDOWN_TIMEOUT_MS })
        flushWindowWarnings()
        void flushLogging()
    }, SHUTDOWN_TIMEOUT_MS - 250)
    const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            log.errorEvent('app.cleanup.timed-out', { timeoutMs: SHUTDOWN_TIMEOUT_MS, step })
            void flushLogging()
            resolve()
        }, SHUTDOWN_TIMEOUT_MS)
    })
    const bounds = closeDiagnostics()
    const teardown = import('./di')
        .then(({ diContainer }) =>
            diContainer.destroyAll(current => {
                step = current
            }),
        )
        .then(() => log.info('app.cleanup.completed'))
        .catch(error => log.error('app.cleanup.failed', error))
        .then(() => {
            step = 'flushing diagnostics'
            flushWindowWarnings()
            return flushLogging()
        })

    // Only release the quit request. Skipping a stalled hook could close a dependency it still uses.
    try {
        await Promise.race([Promise.all([bounds, teardown]), deadline])
    } finally {
        clearTimeout(warning)
        clearTimeout(timer)
    }
}
