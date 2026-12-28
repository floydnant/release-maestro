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
    const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            log.errorEvent('app.cleanup.timed-out', { timeoutMs: SHUTDOWN_TIMEOUT_MS, step })
            resolve()
        }, SHUTDOWN_TIMEOUT_MS)
    })
    const teardown = import('./di')
        .then(({ diContainer }) =>
            diContainer.destroyAll(current => {
                step = current
            }),
        )
        .then(() => log.info('app.cleanup.completed'))
        .catch(error => log.error('app.cleanup.failed', error))
        .then(flushLogging)

    // Only release the quit request. Skipping a stalled hook could close a dependency it still uses.
    try {
        await Promise.race([teardown, deadline])
    } finally {
        clearTimeout(timer)
    }
}
