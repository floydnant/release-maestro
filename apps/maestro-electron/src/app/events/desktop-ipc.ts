import { app, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
    asAppIpcMain,
    desktopDebugRequests,
    type EventChannels,
    type MainIpcContract,
    type PayloadArgs,
    type PayloadOf,
    type RequestChannels,
    type ResponseOf,
} from '@release-maestro/core'
import App from '../app'
import { isRendererFrame } from '../renderer-protocol'
import { ipcInput } from './ipc-input'

const ipc = asAppIpcMain(ipcMain)
const debugChannels = new Set<string>(Object.values(desktopDebugRequests))

function parseArgs<K extends keyof MainIpcContract>(
    channel: K,
    args: PayloadArgs<PayloadOf<MainIpcContract[K]>>,
): PayloadArgs<PayloadOf<MainIpcContract[K]>> {
    const schema = ipcInput[channel]
    if (!schema && args.length === 0) return args
    if (schema && args.length === 1) {
        const parsed = schema.safeParse(args[0])
        // ipc-input checks that each non-void channel has a schema for its exact payload type.
        if (parsed.success) return [parsed.data] as PayloadArgs<PayloadOf<MainIpcContract[K]>>
    }
    throw new Error(`Invalid IPC payload for ${channel}`)
}

function isTrustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const contents = App.mainWindow?.webContents
    const frame = event.senderFrame
    return (
        !!contents &&
        event.sender === contents &&
        !!frame &&
        frame === contents.mainFrame &&
        isRendererFrame(frame, app.isPackaged)
    )
}

export function handle<K extends RequestChannels<MainIpcContract>>(
    channel: K,
    listener: (
        event: IpcMainInvokeEvent,
        ...args: PayloadArgs<PayloadOf<MainIpcContract[K]>>
    ) => ResponseOf<MainIpcContract[K]> | Promise<ResponseOf<MainIpcContract[K]>>,
): void {
    ipc.handle(channel, (event, ...args) => {
        if (!isTrustedSender(event)) throw new Error('Rejected IPC from an untrusted frame')
        if (app.isPackaged && debugChannels.has(channel)) throw new Error('Debug IPC is disabled')
        return listener(event, ...parseArgs(channel, args))
    })
}

export function on<K extends EventChannels<MainIpcContract>>(
    channel: K,
    listener: (event: IpcMainEvent, ...args: PayloadArgs<PayloadOf<MainIpcContract[K]>>) => void,
): void {
    ipc.on(channel, (event, ...args) => {
        if (!isTrustedSender(event)) return
        let payload: PayloadArgs<PayloadOf<MainIpcContract[K]>>
        try {
            payload = parseArgs(channel, args)
        } catch (error) {
            console.warn(error)
            return
        }
        listener(event, ...payload)
    })
}
