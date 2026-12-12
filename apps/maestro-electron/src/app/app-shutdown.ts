const SHUTDOWN_TIMEOUT_MS = 10_000

let cleanup: Promise<void> | null = null

/** Ordinary quit and IPC quit share one teardown and one deadline. */
export function cleanupApplication(): Promise<void> {
    cleanup ??= waitForCleanup()
    return cleanup
}

async function waitForCleanup(): Promise<void> {
    let step = 'loading the DI container'
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            console.error(`Shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms while ${step}`)
            resolve()
        }, SHUTDOWN_TIMEOUT_MS)
    })
    const teardown = import('./di')
        .then(({ diContainer }) =>
            diContainer.destroyAll(current => {
                step = current
            }),
        )
        .catch(error => console.error('Error during cleanup:', error))

    // Only release the quit request. Skipping a stalled hook could close a dependency it still uses.
    try {
        await Promise.race([teardown, deadline])
    } finally {
        clearTimeout(timer)
    }
}
