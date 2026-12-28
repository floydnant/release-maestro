import { deferred } from '../../test/fixtures/deferred.fixture'
import { DiContainer, PROVIDER_DESTROY, PROVIDER_INIT } from './dependency-injection.util'

describe('DiContainer', () => {
    class Resource {}
    class Dependency {}

    beforeEach(() => {
        jest.useFakeTimers()
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    it('shares one async factory and exposes its result only after initialization', async () => {
        const ready = deferred()
        const init = jest.fn(() => ready.promise)
        const useFactory = jest.fn(async () => ({ [PROVIDER_INIT]: init }))
        const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })
        const received = jest.fn((value: Resource) => value)

        const first = container.get(Resource).then(received)
        const second = container.get(Resource).then(received)
        await jest.advanceTimersByTimeAsync(0)
        expect(init).toHaveBeenCalledTimes(1)
        expect(received).not.toHaveBeenCalled()
        expect(container.getReady(Resource)).toBeUndefined()

        ready.resolve()
        const instance = await first
        expect(await second).toBe(instance)
        expect(await container.getReady(Resource)).toBe(instance)
        expect(await container.get(Resource)).toBe(instance)
        expect(useFactory).toHaveBeenCalledTimes(1)
    })

    it('shares a failed initialization and allows a later retry', async () => {
        const error = new Error('Initialization failed')
        const resource = new Resource()
        const useFactory = jest.fn().mockRejectedValueOnce(error).mockResolvedValue(resource)
        const container = new DiContainer({ providers: [{ provide: Resource, useFactory }] })

        await Promise.all([
            expect(container.get(Resource)).rejects.toBe(error),
            expect(container.get(Resource)).rejects.toBe(error),
        ])
        expect(await container.get(Resource)).toBe(resource)
        expect(useFactory).toHaveBeenCalledTimes(2)
    })

    it('shares the factory deadline with later callers and discards a late result', async () => {
        const factory = deferred()
        const late = { [PROVIDER_INIT]: jest.fn(), [PROVIDER_DESTROY]: jest.fn() }
        const useFactory = jest.fn(() => factory.promise.then(() => late))
        const release = jest.fn()
        const container = new DiContainer({
            providers: [
                { provide: Resource, useFactory },
                { provide: Dependency, useValue: { [PROVIDER_DESTROY]: release } },
            ],
        })
        await container.get(Dependency)

        const first = expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
        await jest.advanceTimersByTimeAsync(29_000)
        const second = expect(container.get(Resource)).rejects.toThrow(/Resource.*timed out/)
        const shutdown = container.destroyAll()
        await jest.advanceTimersByTimeAsync(999)
        expect(release).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)
        await Promise.all([first, second, shutdown])
        expect(useFactory).toHaveBeenCalledTimes(1)
        expect(release).toHaveBeenCalledTimes(1)

        factory.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(late[PROVIDER_INIT]).not.toHaveBeenCalled()
        expect(late[PROVIDER_DESTROY]).toHaveBeenCalledTimes(1)
    })

    it('blocks retries until a timed-out init hook settles and its instance is destroyed', async () => {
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

    it.each(['preloaded', 'lazy'])(
        'drains a pending service before closing its %s dependency',
        async mode => {
            const ready = deferred()
            const drained = deferred()
            const stop = jest.fn(() => drained.promise)
            const close = jest.fn()
            const useFactory = async (di: DiContainer) => {
                await ready.promise
                await di.get(Dependency)
                return { [PROVIDER_DESTROY]: stop }
            }
            const container = new DiContainer({
                providers: [
                    { provide: Resource, useFactory },
                    { provide: Dependency, useValue: { [PROVIDER_DESTROY]: close } },
                ],
            })
            if (mode === 'preloaded') await container.get(Dependency)

            const requested = container.get(Resource)
            const shutdown = container.destroyAll()
            ready.resolve()
            await jest.advanceTimersByTimeAsync(0)
            expect(stop).toHaveBeenCalledTimes(1)
            expect(close).not.toHaveBeenCalled()
            expect(await container.get(Resource)).toBe(await requested)

            drained.resolve()
            await shutdown
            expect(close).toHaveBeenCalledTimes(1)
        },
    )

    it('finishes shutdown if a late request fails while another provider is pending', async () => {
        const ready = deferred()
        const late = deferred()
        const cleanup = jest.fn()
        const fail = async () => {
            await late.promise
            throw new Error('late failure')
        }
        const container = new DiContainer({
            providers: [
                { provide: Resource, useFactory: () => ready.promise.then(() => new Resource()) },
                { provide: Dependency, useFactory: fail },
            ],
        })
        container.registerOnDestroy(cleanup)
        const pending = container.get(Resource)
        const shutdown = container.destroyAll()
        const failed = expect(container.get(Dependency)).rejects.toThrow('late failure')
        ready.resolve()
        await pending
        await jest.advanceTimersByTimeAsync(0)
        expect(cleanup).not.toHaveBeenCalled()
        late.resolve()
        await Promise.all([failed, shutdown])
        expect(cleanup).toHaveBeenCalledTimes(1)
    })

    it('refuses new providers once destroy hooks start', async () => {
        const finish = deferred()
        const destroy = jest.fn(() => finish.promise)
        const useFactory = jest.fn(() => new Dependency())
        const container = new DiContainer({
            providers: [
                { provide: Dependency, useFactory },
                { provide: Resource, useValue: { [PROVIDER_DESTROY]: destroy } },
            ],
        })
        await container.get(Resource)
        const shutdown = container.destroyAll()
        await jest.advanceTimersByTimeAsync(0)
        expect(destroy).toHaveBeenCalledTimes(1)
        await expect(container.get(Dependency)).rejects.toThrow(/Dependency.*teardown/)
        expect(useFactory).not.toHaveBeenCalled()
        finish.resolve()
        await shutdown
    })

    it('reports a failed destroy hook and still releases dependencies', async () => {
        const failure = new Error('failed to stop resource')
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        const release = jest.fn()
        const cleanup = jest.fn()
        const destroy = jest.fn().mockRejectedValue(failure)
        const container = new DiContainer({
            providers: [
                { provide: Dependency, useValue: { [PROVIDER_DESTROY]: release } },
                { provide: Resource, useValue: { [PROVIDER_DESTROY]: destroy } },
            ],
        })
        container.registerOnDestroy(cleanup)
        await container.get(Dependency)
        await container.get(Resource)

        await container.destroyAll()
        expect(report).toHaveBeenCalledWith(
            '[main:dependency-injection] di.provider.destroy.failed',
            expect.objectContaining({ errorName: 'Error' }),
        )
        expect(release).toHaveBeenCalledTimes(1)
        expect(cleanup).toHaveBeenCalledTimes(1)
    })

    it('waits for the remaining global hooks after synchronous and async failures', async () => {
        const container = new DiContainer({ providers: [] })
        const failure = new Error('cleanup failed')
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        const finish = deferred()
        const done = jest.fn()
        container.registerOnDestroy(() => {
            throw failure
        })
        container.registerOnDestroy(() => Promise.reject(failure))
        container.registerOnDestroy(() => finish.promise)

        const shutdown = container.destroyAll().then(done)
        await jest.advanceTimersByTimeAsync(0)
        expect(done).not.toHaveBeenCalled()
        finish.resolve()
        await shutdown
        expect(report).toHaveBeenCalledTimes(2)
    })
})
