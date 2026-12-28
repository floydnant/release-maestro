import { ipcOperations } from './app-ipc.contract'
import type {
    IpcCommandDef,
    IpcEventDef,
    IpcOperation,
    IpcRequestDef,
    PayloadArgs,
    PayloadOf,
    ResponseOf,
} from './ipc-contract'

type Operations = typeof ipcOperations

type ChannelMap<Match extends IpcOperation> = {
    [K in keyof Operations as Operations[K] extends Match ? K : never]: Operations[K]['channel']
}

function selectChannels<Match extends IpcOperation>(
    matches: (operation: IpcOperation) => operation is Match,
): ChannelMap<Match> {
    // The filter and mapped type select the same operation keys.
    return Object.fromEntries(
        Object.entries(ipcOperations)
            .filter(([, operation]) => matches(operation))
            .map(([name, operation]) => [name, operation.channel]),
    ) as ChannelMap<Match>
}

export const desktopRequests = selectChannels(
    (operation): operation is IpcRequestDef & { developmentOnly?: never } =>
        operation.kind === 'request' && !operation.developmentOnly,
)
export const desktopDebugRequests = selectChannels(
    (operation): operation is IpcRequestDef & { developmentOnly: true } =>
        operation.kind === 'request' && operation.developmentOnly === true,
)
export const desktopCommands = selectChannels(
    (operation): operation is IpcCommandDef => operation.kind === 'command',
)
export const desktopSubscriptions = selectChannels(
    (operation): operation is IpcEventDef => operation.kind === 'event',
)

type DesktopRequests<Names extends keyof Operations> = {
    [K in Names]: (...args: PayloadArgs<PayloadOf<Operations[K]>>) => Promise<ResponseOf<Operations[K]>>
}

export type DesktopEventPayloads = {
    [K in keyof typeof desktopSubscriptions]: PayloadOf<Operations[K]>
}

export type DesktopSubscriptions = {
    [K in keyof DesktopEventPayloads]: (listener: (payload: DesktopEventPayloads[K]) => void) => () => void
}

export type DesktopApi = DesktopRequests<keyof typeof desktopRequests> & {
    [K in keyof typeof desktopCommands]: () => void
} & {
    readonly subscriptions: DesktopSubscriptions
    readonly platform: string
    getPathForFile(file: File): string | null
    readonly debug?: DesktopRequests<keyof typeof desktopDebugRequests>
}
export { viewerRequests, type ViewerApi } from '../logging/viewer'
