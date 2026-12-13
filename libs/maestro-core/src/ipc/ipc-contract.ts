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

export interface IpcCommandDef extends ChannelOptions {
    readonly kind: 'command'
}

export interface IpcEventDef<TPayload = unknown> extends EventOptions {
    readonly kind: 'event'
    readonly __payload?: TPayload
}

export type IpcOperation = IpcRequestDef | IpcCommandDef | IpcEventDef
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

/**
 * A payload-free instruction sent from renderer to main without waiting for a reply.
 */
export function defineIpcCommand<const Channel extends string>({ channel }: { channel: Channel }) {
    return { kind: 'command', channel } as const
}

/** A notification sent by main to listeners in the renderer. */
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
