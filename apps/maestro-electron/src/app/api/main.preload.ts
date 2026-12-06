import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { EmailImportProgressUpdate, LibraryScanStatusEvent } from '@release-maestro/core'
import {
    desktopCommands,
    desktopDebugRequests,
    desktopRequests,
    desktopSubscriptions,
    type DesktopApi,
} from '@release-maestro/core/desktop-api'

const request =
    (channel: string) =>
    (...args: unknown[]) =>
        ipcRenderer.invoke(channel, ...args)
const command =
    (channel: string) =>
    (...args: unknown[]) =>
        ipcRenderer.send(channel, ...args)
const subscription =
    <T>(channel: string) =>
    (listener: (payload: T) => void) => {
        const handler = (_event: IpcRendererEvent, payload: T) => listener(payload)
        ipcRenderer.on(channel, handler)
        return () => {
            ipcRenderer.off(channel, handler)
        }
    }

function bindChannels<T extends Record<string, string>, R>(
    channels: T,
    bind: (channel: string) => R,
): { [K in keyof T]: R } {
    // Object.fromEntries cannot express that each key from the channel table is retained.
    return Object.fromEntries(Object.entries(channels).map(([name, channel]) => [name, bind(channel)])) as {
        [K in keyof T]: R
    }
}

const api = {
    ...bindChannels(desktopRequests, request),
    ...bindChannels(desktopCommands, command),
    onEmailImportProgress: subscription<EmailImportProgressUpdate>(
        desktopSubscriptions.onEmailImportProgress,
    ),
    onScanStatus: subscription<LibraryScanStatusEvent>(desktopSubscriptions.onScanStatus),
    platform: process.platform,
    getPathForFile(file: File) {
        return webUtils.getPathForFile(file) || null
    },
    ...(process.argv.includes('--release-maestro-debug')
        ? { debug: bindChannels(desktopDebugRequests, request) }
        : {}),
} satisfies DesktopApi

contextBridge.exposeInMainWorld('maestro', api)
