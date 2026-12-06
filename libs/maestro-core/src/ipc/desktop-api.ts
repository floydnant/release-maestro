import {
    mainOperations,
    rendererOperations,
    type MainIpcContract,
    type RendererIpcContract,
} from './app-ipc.contract'
import type {
    IpcEventDef,
    IpcOperation,
    IpcOperations,
    IpcRequestDef,
    PayloadArgs,
    PayloadOf,
    ResponseOf,
} from './ipc-contract'

type ChannelMap<T extends IpcOperations, Match extends IpcOperation> = {
    [K in keyof T as T[K] extends Match ? K : never]: T[K]['channel']
}

function selectChannels<T extends IpcOperations, Match extends IpcOperation>(
    operations: T,
    matches: (operation: IpcOperation) => operation is Match,
): ChannelMap<T, Match> {
    // The filter and mapped type select the same operation keys.
    return Object.fromEntries(
        Object.entries(operations)
            .filter(([, operation]) => matches(operation))
            .map(([name, operation]) => [name, operation.channel]),
    ) as ChannelMap<T, Match>
}

export const desktopRequests = selectChannels(
    mainOperations,
    (operation): operation is IpcRequestDef & { developmentOnly?: never } =>
        operation.kind === 'request' && !operation.developmentOnly,
)
export const desktopDebugRequests = selectChannels(
    mainOperations,
    (operation): operation is IpcRequestDef & { developmentOnly: true } =>
        operation.kind === 'request' && operation.developmentOnly === true,
)
export const desktopCommands = selectChannels(
    mainOperations,
    (operation): operation is IpcEventDef => operation.kind === 'event',
)
export const desktopSubscriptions = selectChannels(
    rendererOperations,
    (operation): operation is IpcEventDef => operation.kind === 'event',
)

type RequestChannel = Extract<MainIpcContract[keyof MainIpcContract], IpcRequestDef>['channel']

type DesktopRequests<T extends Record<string, RequestChannel>> = {
    [K in keyof T]: (
        ...args: PayloadArgs<PayloadOf<MainIpcContract[T[K]]>>
    ) => Promise<ResponseOf<MainIpcContract[T[K]]>>
}

export type DesktopSubscriptions = {
    [K in keyof typeof desktopSubscriptions]: (
        listener: (payload: PayloadOf<RendererIpcContract[(typeof desktopSubscriptions)[K]]>) => void,
    ) => () => void
}

export type DesktopApi = DesktopRequests<typeof desktopRequests> &
    DesktopSubscriptions & {
        [K in keyof typeof desktopCommands]: () => void
    } & {
        readonly platform: string
        getPathForFile(file: File): string | null
        readonly debug?: DesktopRequests<typeof desktopDebugRequests>
    }
