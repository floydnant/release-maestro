import type { z } from 'zod'

interface ChannelOptions {
    readonly channel: string
}

interface RequestOptions extends ChannelOptions {
    readonly developmentOnly?: true
    readonly input?: z.ZodType
}

interface EventOptions extends ChannelOptions {
    readonly developmentOnly?: never
}

export interface IpcRequestDef<TResponse = unknown> extends RequestOptions {
    readonly kind: 'request'
    readonly __response?: TResponse
}

export interface IpcEventDef<TPayload = unknown> extends EventOptions {
    readonly kind: 'event'
    readonly __payload?: TPayload
}

export type IpcOperation = IpcRequestDef | IpcEventDef
export type IpcOperations = Record<string, IpcOperation>

/**
 * A renderer request handled by main. The input schema also supplies the payload type.
 *
 * The name omits `ToMain` because Electron's `ipcRenderer.invoke` and `ipcMain.handle`
 * already fix the direction. Revisit directional names if a feature needs main to ask
 * a renderer for a result. That flow requires an explicit reply from the renderer.
 */
export const defineIpcRequest =
    <TResponse = void>() =>
    <const Options extends RequestOptions>(
        options: Options,
    ): Options & { readonly kind: 'request'; readonly __response?: TResponse } => ({
        ...options,
        kind: 'request',
    })

/** A fire-and-forget channel. Only main-to-renderer events carry a payload. */
export const defineIpcEvent =
    <TPayload = void>() =>
    <const Options extends EventOptions>(
        options: Options,
    ): Options & { readonly kind: 'event'; readonly __payload?: TPayload } => ({
        ...options,
        kind: 'event',
    })

export type PayloadOf<T> = T extends { readonly input: infer Schema extends z.ZodType }
    ? z.output<Schema>
    : T extends IpcEventDef<infer Payload>
      ? Payload
      : void

export type ResponseOf<T> = T extends IpcRequestDef<infer Response> ? Response : never

export type PayloadArgs<T> = [T] extends [void] ? [] : [payload: T]

export type ByChannel<T extends IpcOperations> = {
    [Operation in T[keyof T] as Operation['channel']]: Operation
}
