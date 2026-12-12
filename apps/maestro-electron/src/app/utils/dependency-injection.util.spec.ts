import { DiContainer, PROVIDER_DESTROY, PROVIDER_INIT } from './dependency-injection.util'

const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>(done => (resolve = done))
    return { promise, resolve }
}

describe('DiContainer singleton initialization', () => {
    class Resource {}

    it('shares an async factory between concurrent callers and caches its result', async () => {
        const ready = deferred()
        const useFactory = jest.fn(async () => {
            await ready.promise
            return new Resource()
        })
        const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })

        const first = container.get(Resource)
        const second = container.get(Resource)
        ready.resolve()

        const [firstResource, secondResource] = await Promise.all([first, second])
        expect(firstResource).toBe(secondResource)
        expect(await container.get(Resource)).toBe(firstResource)
        expect(useFactory).toHaveBeenCalledTimes(1)
    })

    it('waits for one initialization hook before exposing the shared instance', async () => {
        const started = deferred()
        const ready = deferred()
        const resource = {
            [PROVIDER_INIT]: jest.fn(async () => {
                started.resolve()
                await ready.promise
            }),
        }
        const useFactory = jest.fn(() => resource)
        const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })
        const resolved = jest.fn()

        const first = container.get(Resource).then(value => {
            resolved()
            return value
        })
        const second = container.get(Resource)
        await started.promise
        expect(resolved).not.toHaveBeenCalled()
        ready.resolve()

        expect(await first).toBe(resource)
        expect(await second).toBe(resource)
        expect(useFactory).toHaveBeenCalledTimes(1)
        expect(resource[PROVIDER_INIT]).toHaveBeenCalledTimes(1)
    })

    it('shares a failed initialization and allows a later retry', async () => {
        const error = new Error('Initialization failed')
        const resource = new Resource()
        const useFactory = jest.fn().mockRejectedValueOnce(error).mockResolvedValue(resource)
        const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })

        const outcomes = await Promise.allSettled([container.get(Resource), container.get(Resource)])

        expect(outcomes).toEqual([
            { status: 'rejected', reason: error },
            { status: 'rejected', reason: error },
        ])
        expect(useFactory).toHaveBeenCalledTimes(1)
        expect(await container.get(Resource)).toBe(resource)
        expect(useFactory).toHaveBeenCalledTimes(2)
    })

    describe('stalled initialization', () => {
        beforeEach(() => {
            jest.useFakeTimers()
        })

        afterEach(() => {
            jest.useRealTimers()
        })

        it('bounds the shared wait and still cleans up ready providers and global hooks', async () => {
            class Ready {}
            const destroy = jest.fn()
            const cleanup = jest.fn()
            const factory = deferred()
            const late = { [PROVIDER_INIT]: jest.fn(), [PROVIDER_DESTROY]: jest.fn() }
            const useFactory = jest.fn(async () => {
                await factory.promise
                return late
            })
            const container = new DiContainer({
                providers: [
                    { provide: Ready, useValue: { [PROVIDER_DESTROY]: destroy } },
                    { provide: Resource, useFactory },
                ],
            })
            container.registerOnDestroy(cleanup)
            await container.get(Ready)

            const first = expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
            await jest.advanceTimersByTimeAsync(29_000)
            const second = expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
            const shutdown = container.destroyAll()
            await jest.advanceTimersByTimeAsync(999)
            expect(cleanup).not.toHaveBeenCalled()
            await jest.advanceTimersByTimeAsync(1)

            await Promise.all([first, second, shutdown])
            expect(useFactory).toHaveBeenCalledTimes(1)
            expect(destroy).toHaveBeenCalledTimes(1)
            expect(cleanup).toHaveBeenCalledTimes(1)

            factory.resolve()
            await jest.advanceTimersByTimeAsync(0)
            expect(late[PROVIDER_INIT]).not.toHaveBeenCalled()
            expect(late[PROVIDER_DESTROY]).toHaveBeenCalledTimes(1)
        })

        it('never overlaps attempts and disposes an instance whose init hook finishes late', async () => {
            const ready = deferred()
            const destroy = jest.fn()
            const late = { [PROVIDER_INIT]: () => ready.promise, [PROVIDER_DESTROY]: destroy }
            const retry = new Resource()
            const useFactory = jest.fn().mockReturnValueOnce(late).mockReturnValue(retry)
            const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })

            const first = expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
            await jest.advanceTimersByTimeAsync(30_000)
            await first
            await expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
            expect(useFactory).toHaveBeenCalledTimes(1)
            expect(destroy).not.toHaveBeenCalled()

            ready.resolve()
            await jest.advanceTimersByTimeAsync(0)
            expect(destroy).toHaveBeenCalledTimes(1)
            expect(await container.get(Resource)).toBe(retry)
            expect(jest.getTimerCount()).toBe(0)
        })
    })

    it('drains initialization before destroying the instance during shutdown', async () => {
        const ready = deferred()
        const resource = { [PROVIDER_DESTROY]: jest.fn() }
        const container = new DiContainer({
            providers: [
                {
                    provide: Resource,
                    useFactory: async () => {
                        await ready.promise
                        return resource
                    },
                },
            ],
        })

        const requested = container.get(Resource)
        const destroyed = container.destroyAll()
        expect(resource[PROVIDER_DESTROY]).not.toHaveBeenCalled()
        ready.resolve()
        await requested
        await destroyed

        expect(resource[PROVIDER_DESTROY]).toHaveBeenCalledTimes(1)
    })

    it('destroys dependencies created while shutdown waits for initialization', async () => {
        class Dependency {}
        const ready = deferred()
        const dependency = { [PROVIDER_DESTROY]: jest.fn() }
        const resource = { [PROVIDER_DESTROY]: jest.fn() }
        const container = new DiContainer({
            providers: [
                { provide: Dependency, useValue: dependency },
                {
                    provide: Resource,
                    useFactory: async di => {
                        await ready.promise
                        await di.get(Dependency)
                        return resource
                    },
                },
            ],
        })

        const requested = container.get(Resource)
        const destroyed = container.destroyAll()
        ready.resolve()
        await requested
        await destroyed

        expect(resource[PROVIDER_DESTROY]).toHaveBeenCalledTimes(1)
        expect(dependency[PROVIDER_DESTROY]).toHaveBeenCalledTimes(1)
    })

    it('runs global cleanup when a provider requested during shutdown fails to initialize', async () => {
        const ready = deferred()
        const error = new Error('Late initialization failed')
        const container = new DiContainer({
            providers: [
                {
                    provide: Resource,
                    useFactory: async () => {
                        await ready.promise
                        throw error
                    },
                },
            ],
        })
        const cleanup = jest.fn()
        container.registerOnDestroy(cleanup)

        const shutdown = container.destroyAll()
        const requested = container.get(Resource)
        const outcomes = Promise.allSettled([requested, shutdown])
        ready.resolve()

        expect(await outcomes).toEqual([
            { status: 'rejected', reason: error },
            { status: 'fulfilled', value: undefined },
        ])
        expect(cleanup).toHaveBeenCalledTimes(1)
    })
})
