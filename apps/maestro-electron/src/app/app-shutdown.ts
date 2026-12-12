let cleanup: Promise<void> | null = null

/** Ordinary quit and IPC quit share a single teardown. */
export function cleanupApplication(): Promise<void> {
    cleanup ??= import('./di')
        .then(({ diContainer }) => diContainer.destroyAll())
        .catch(error => console.error('Error during cleanup:', error))

    return cleanup
}
