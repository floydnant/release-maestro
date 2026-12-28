import { createMainLogger } from '../logging/logger'
import { DiProviderNotFoundException } from './dependency-injection.exceptions'

const log = createMainLogger('dependency-injection')
const PROVIDER_INIT_TIMEOUT_MS = 30_000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyConstructor<TInstance> = new (...args: any[]) => TInstance

/**
 * Symbol to identify a provider method that is called automatically
 * by the dependency injection system when the provider is instantiated
 */
export const PROVIDER_INIT = Symbol('PROVIDER_INIT')
/**
 * Symbol to identify a provider method that is called automatically
 * by the dependency injection system when the provider is destroyed
 */
export const PROVIDER_DESTROY = Symbol('PROVIDER_DESTROY')

export class CustomInjectionToken<TValue extends object> {
    constructor(public readonly name: string) {}

    // This property exists only for type inference, never at runtime
    private readonly _value!: TValue
}

export type InjectionToken<TValue extends object> = AnyConstructor<TValue> | CustomInjectionToken<TValue>

export type ProviderFactory<TValue> = (di: DiContainer) => TValue | Promise<TValue>

export type ValueProvider<TInjectionToken extends InjectionToken<object>> = {
    provide: TInjectionToken
    useValue: TInjectionToken extends InjectionToken<infer V> ? V : never
}
export type FactoryProvider<TInjectionToken extends InjectionToken<object>> = {
    provide: TInjectionToken
    useFactory: ProviderFactory<TInjectionToken extends InjectionToken<infer V> ? V : never>
}

/**
 * A provider is a configuration object that describes how to resolve an injection token.
 */
export type Provider<TInjectionToken extends InjectionToken<object>> =
    ValueProvider<TInjectionToken> | FactoryProvider<TInjectionToken>

export type OnDestroyFn = () => void | Promise<void>

export const isValueProvider = <TValue extends object>(
    provider: Provider<InjectionToken<TValue>>,
): provider is ValueProvider<InjectionToken<TValue>> => 'useValue' in provider
export const isFactoryProvider = <TValue extends object>(
    provider: Provider<InjectionToken<TValue>>,
): provider is FactoryProvider<InjectionToken<TValue>> => 'useFactory' in provider

export class DiContainer {
    constructor(
        private config: {
            providers: Provider<InjectionToken<object>>[]
            debugLogs?: boolean
        },
    ) {
        // If multiple providers are registered for the same injection token, the last one defined should be used.
        this.config.providers.reverse()
    }

    private instances = new Map<InjectionToken<object>, Promise<object>>()
    private readonly initializationOrder = new Set<InjectionToken<object>>()
    private teardownStarted = false
    private globalOnDestroyFns: OnDestroyFn[] = []

    /**
     * Resolves the value for the given injection token.
     */
    async get<TValue extends object>(injectionToken: InjectionToken<TValue>): Promise<TValue> {
        if (this.config.debugLogs) {
            log.debug('di.resolve.started', { provider: injectionToken.name })
        }

        // check current scope's cache
        const cachedValue = this.getExisting(injectionToken)
        if (cachedValue) {
            if (this.config.debugLogs) {
                log.debug('di.resolve.cached', { provider: injectionToken.name })
            }

            return cachedValue
        }

        if (this.teardownStarted) {
            throw new Error(`Cannot initialize '${injectionToken.name}' during teardown`)
        }

        // check current scope's providers
        const provider = this.getProvider(injectionToken)
        if (provider) {
            // Defer the factory so the shared promise is cached before it requests dependencies.
            const initialization = Promise.resolve().then(() => this.initProvider(provider))
            this.instances.set(injectionToken, initialization)

            const instance = await initialization
            this.initializationOrder.add(injectionToken)
            return instance
        }

        throw new DiProviderNotFoundException(injectionToken)
    }

    /**
     * Registers a destroy hook that will be called when `destroyAll()` is called.
     */
    registerOnDestroy(onDestroy: OnDestroyFn): void {
        this.globalOnDestroyFns.push(onDestroy)
    }

    private async initProvider<TValue extends object>(
        provider: Provider<InjectionToken<TValue>>,
    ): Promise<TValue> {
        if (isValueProvider(provider)) return provider.useValue

        const token = provider.provide
        if (this.config.debugLogs) log.debug('di.provider.initialize.started', { provider: token.name })

        let timer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true
                reject(
                    new Error(
                        `Initialization of '${token.name}' timed out after ${PROVIDER_INIT_TIMEOUT_MS}ms`,
                    ),
                )
            }, PROVIDER_INIT_TIMEOUT_MS)
        })
        const initialize = async () => {
            const value = await provider.useFactory(this)
            let ready = false
            try {
                if (!timedOut && PROVIDER_INIT in value && typeof value[PROVIDER_INIT] == 'function') {
                    await value[PROVIDER_INIT]()
                }
                ready = !timedOut
                return value
            } finally {
                // A failed hook may already own a resource, such as a database opened before migration.
                if (!ready) await this.destroyInstance(token, value)
            }
        }

        const work = initialize()
        try {
            return await Promise.race([work, timeout])
        } catch (error) {
            log.error('di.provider.initialize.failed', error, { provider: token.name, timedOut })
            if (timedOut) {
                // A timeout cannot cancel the factory. Keep retries from creating a second instance
                // until the abandoned attempt settles and any late resource has been released.
                void work
                    .catch(error =>
                        log.error('di.provider.late-initialize.failed', error, { provider: token.name }),
                    )
                    .finally(() => this.instances.delete(token))
            } else {
                this.instances.delete(token)
            }
            throw error
        } finally {
            clearTimeout(timer)
        }
    }

    /** Observe only initialized providers, without joining a pending factory. */
    getReady<TValue extends object>(token: InjectionToken<TValue>) {
        return this.initializationOrder.has(token) ? this.getExisting(token) : undefined
    }

    /** Join an existing request without starting a provider just to cancel its work. */
    getExisting<TValue extends object>(injectionToken: InjectionToken<TValue>): Promise<TValue> | undefined {
        return this.instances.get(injectionToken) as Promise<TValue> | undefined
    }

    private getProvider<TValue extends object>(
        injectionToken: InjectionToken<TValue>,
    ): Provider<InjectionToken<TValue>> | undefined {
        const provider = this.config.providers.find(p => p.provide == injectionToken)
        if (provider) return provider as Provider<InjectionToken<TValue>>

        if (this.config.debugLogs) {
            log.debug('di.provider.missing', { provider: injectionToken.name })
        }

        return undefined
    }

    overrideProvider(provider: Provider<InjectionToken<object>>): DiContainer {
        const existingProviderIndex = this.config.providers.findIndex(p => p.provide == provider.provide)

        if (existingProviderIndex == -1) {
            if (this.config.debugLogs) {
                log.debug('di.provider.override-added', { provider: provider.provide.name })
            }

            this.config.providers.unshift(provider)
            return this
        }

        this.config.providers.splice(existingProviderIndex, 1, provider)
        if (this.config.debugLogs) {
            log.debug('di.provider.overridden', { provider: provider.provide.name })
        }

        return this
    }

    async destroy(injectionToken: InjectionToken<object>): Promise<void> {
        if (this.config.debugLogs) {
            log.debug('di.provider.destroy.started', { provider: injectionToken.name })
        }

        let instance: object | undefined
        try {
            instance = await this.instances.get(injectionToken)
        } catch {
            return
        }
        if (!instance) return

        await this.destroyInstance(injectionToken, instance)
        this.instances.delete(injectionToken)
        this.initializationOrder.delete(injectionToken)
    }

    private async destroyInstance(token: InjectionToken<object>, instance: object): Promise<void> {
        try {
            if (PROVIDER_DESTROY in instance && typeof instance[PROVIDER_DESTROY] == 'function') {
                await instance[PROVIDER_DESTROY]()
            }
        } catch (error) {
            log.error('di.provider.destroy.failed', error, { provider: token.name })
        }
    }

    async destroyAll(onProgress?: (step: string) => void): Promise<void> {
        if (this.config.debugLogs) log.debug('di.destroy-all.started')

        // The live iterator also visits dependencies requested while a factory is still running.
        for (const [token, initialization] of this.instances) {
            onProgress?.(`waiting for '${token.name}' to initialize`)
            await initialization.catch(() => undefined)
        }
        this.teardownStarted = true

        // A service finishes initializing after its dependencies. Drain it before closing them.
        for (const token of [...this.initializationOrder].reverse()) {
            onProgress?.(`destroying '${token.name}'`)
            await this.destroy(token)
        }
        onProgress?.('running global cleanup')
        await Promise.all(
            this.globalOnDestroyFns.map(async fn => {
                try {
                    await fn()
                } catch (error) {
                    log.error('di.cleanup.failed', error)
                }
            }),
        )

        if (this.config.debugLogs) log.debug('di.destroy-all.completed')
    }
}
