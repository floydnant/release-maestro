import { DiProviderNotFoundException } from './dependency-injection.exceptions'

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
    private instanceOnDestroyFns = new Map<InjectionToken<object>, OnDestroyFn>()
    private globalOnDestroyFns: OnDestroyFn[] = []

    /**
     * Resolves the value for the given injection token.
     */
    async get<TValue extends object>(injectionToken: InjectionToken<TValue>): Promise<TValue> {
        if (this.config.debugLogs) {
            console.group(`Retrieving '${injectionToken.name}'`)
        }

        // check current scope's cache
        const cachedValue = this.getValue(injectionToken)
        if (cachedValue) {
            if (this.config.debugLogs) {
                console.debug(`Found cached value for '${injectionToken.name}'`)
                console.groupEnd()
            }

            return cachedValue
        }

        // check current scope's providers
        const provider = this.getProvider(injectionToken)
        if (provider) {
            // Defer the factory so the shared promise is cached before it requests dependencies.
            const initialization = Promise.resolve().then(() => this.initProvider(provider))
            this.instances.set(injectionToken, initialization)

            try {
                return await initialization
            } finally {
                if (this.config.debugLogs) console.groupEnd()
            }
        }

        if (this.config.debugLogs) console.groupEnd()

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
        if (this.config.debugLogs) console.group(`Instantiating '${token.name}'`)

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
            try {
                if (!timedOut && PROVIDER_INIT in value && typeof value[PROVIDER_INIT] == 'function') {
                    await value[PROVIDER_INIT]()
                }
                return value
            } finally {
                if (timedOut) await this.destroyInstance(value)
            }
        }

        const work = initialize()
        try {
            return await Promise.race([work, timeout])
        } catch (error) {
            if (timedOut) {
                // A timeout cannot cancel the factory. Keep retries from creating a second instance
                // until the abandoned attempt settles and any late resource has been released.
                void work
                    .catch(error =>
                        console.error(`Late initialization or cleanup of '${token.name}' failed:`, error),
                    )
                    .finally(() => this.instances.delete(token))
            } else {
                this.instances.delete(token)
            }
            throw error
        } finally {
            clearTimeout(timer)
            if (this.config.debugLogs) console.groupEnd()
        }
    }

    private getValue<TValue extends object>(
        injectionToken: InjectionToken<TValue>,
    ): Promise<TValue> | undefined {
        const value = this.instances.get(injectionToken) as Promise<TValue> | undefined
        return value
    }

    private getProvider<TValue extends object>(
        injectionToken: InjectionToken<TValue>,
    ): Provider<InjectionToken<TValue>> | undefined {
        const provider = this.config.providers.find(p => p.provide == injectionToken)
        if (provider) return provider as Provider<InjectionToken<TValue>>

        if (this.config.debugLogs) {
            console.debug(`No provider for '${injectionToken.name}' in the current scope`)
        }

        return undefined
    }

    overrideProvider(provider: Provider<InjectionToken<object>>): DiContainer {
        const existingProviderIndex = this.config.providers.findIndex(p => p.provide == provider.provide)

        if (existingProviderIndex == -1) {
            if (this.config.debugLogs) {
                console.debug(
                    `Tried overriding '${provider.provide.name}' but no existing provider was found. Adding`,
                    provider,
                    'instead.',
                )
            }

            this.config.providers.unshift(provider)
            return this
        }

        const [originalProvider] = this.config.providers.splice(existingProviderIndex, 1, provider)
        if (this.config.debugLogs) {
            console.debug('Overridden provider', originalProvider, 'with', provider)
        }

        return this
    }

    async destroy(injectionToken: InjectionToken<object>): Promise<void> {
        if (this.config.debugLogs) {
            console.debug(`Destroying '${injectionToken.name}'`)
        }

        let instance: object | undefined
        try {
            instance = await this.instances.get(injectionToken)
        } catch {
            return
        }
        if (instance) await this.destroyInstance(instance)

        const externalDestroyFn = this.instanceOnDestroyFns.get(injectionToken)
        await externalDestroyFn?.()

        this.instances.delete(injectionToken)
        this.instanceOnDestroyFns.delete(injectionToken)
    }

    private async destroyInstance(instance: object): Promise<void> {
        if (PROVIDER_DESTROY in instance && typeof instance[PROVIDER_DESTROY] == 'function') {
            await instance[PROVIDER_DESTROY]()
        }
    }

    async destroyAll(): Promise<void> {
        if (this.config.debugLogs) console.group('Destroying all instances')

        await Promise.allSettled(this.instances.values())
        await Promise.all(Array.from(this.instances.keys()).map(token => this.destroy(token)))
        await Promise.all(this.globalOnDestroyFns.map(fn => fn()))

        if (this.config.debugLogs) console.groupEnd()
    }
}
