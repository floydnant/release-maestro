import { app, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type {
    IpcOperationOfKind,
    IpcRequestDef,
    PayloadArgs,
    PayloadOf,
    ResponseOf,
} from '@release-maestro/core'
import App from '../app'
import { diagnosticsWindow } from '../diagnostics-window'
import { viewerRequests } from '@release-maestro/core'
import { isRendererFrame } from '../renderer-protocol'

function parseArgs<T extends IpcRequestDef>(operation: T, args: unknown[]): PayloadArgs<PayloadOf<T>> {
    const { channel, input } = operation
    // The descriptor supplies both the schema and the corresponding argument tuple type.
    if (!input && args.length === 0) return [] as PayloadArgs<PayloadOf<T>>
    if (input && args.length === 1) {
        const parsed = input.safeParse(args[0])
        if (parsed.success) return [parsed.data] as PayloadArgs<PayloadOf<T>>
    }
    throw new Error(`Invalid IPC payload for ${channel}`)
}

function isTrustedSender(event: IpcMainEvent | IpcMainInvokeEvent, viewer = false): boolean {
    const contents = (viewer ? diagnosticsWindow() : App.mainWindow)?.webContents
    const frame = event.senderFrame
    return (
        !!contents &&
        event.sender === contents &&
        !!frame &&
        frame === contents.mainFrame &&
        isRendererFrame(frame, app.isPackaged)
    )
}

type ViewerRequest = (typeof viewerRequests)[keyof typeof viewerRequests]
const viewerOperations = new Set<IpcRequestDef>(Object.values(viewerRequests))

export function handle<T extends IpcOperationOfKind<'request'> | ViewerRequest>(
    operation: T,
    listener: (
        event: IpcMainInvokeEvent,
        ...args: PayloadArgs<PayloadOf<T>>
    ) => ResponseOf<T> | Promise<ResponseOf<T>>,
): void {
    if ('developmentOnly' in operation && operation.developmentOnly && !App.debugIpcEnabled) return
    ipcMain.handle(operation.channel, (event, ...args: unknown[]) => {
        if (!isTrustedSender(event, viewerOperations.has(operation)))
            throw new Error('Rejected IPC from an untrusted frame')
        return listener(event, ...parseArgs(operation, args))
    })
}

export function on(operation: IpcOperationOfKind<'command'>, listener: (event: IpcMainEvent) => void): void {
    ipcMain.on(operation.channel, (event, ...args: unknown[]) => {
        if (!isTrustedSender(event)) return
        if (args.length !== 0) {
            console.warn(`Invalid IPC payload for ${operation.channel}`)
            return
        }
        return listener(event)
    })
}
