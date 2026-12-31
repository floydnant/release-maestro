import { app, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type {
    IpcOperationOfKind,
    IpcRequestDef,
    PayloadArgs,
    PayloadOf,
    ResponseOf,
} from '@release-maestro/core'
import { createMainLogger } from '../logging/logger'
import App from '../app'
import { isRendererFrame } from '../renderer-protocol'

const log = createMainLogger('ipc')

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

export function handle<T extends IpcOperationOfKind<'request'>>(
    operation: T,
    listener: (
        event: IpcMainInvokeEvent,
        ...args: PayloadArgs<PayloadOf<T>>
    ) => ResponseOf<T> | Promise<ResponseOf<T>>,
): void {
    if ('developmentOnly' in operation && operation.developmentOnly && !App.debugIpcEnabled) return
    ipcMain.handle(operation.channel, (event, ...args: unknown[]) => {
        if (!isTrustedSender(event)) throw new Error('Rejected IPC from an untrusted frame')
        // Electron flattens rejected errors across IPC. Capture the original
        // cause and stack here, without the request arguments or response.
        const failed = (error: unknown): never => {
            log.error('ipc.request.failed', error, { channel: operation.channel })
            throw error
        }
        try {
            const result = listener(event, ...parseArgs(operation, args))
            return result instanceof Promise ? result.catch(failed) : result
        } catch (error) {
            return failed(error)
        }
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
