export const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>(done => (resolve = done))
    return { promise, resolve }
}
