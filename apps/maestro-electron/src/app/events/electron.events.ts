/**
 * This module is responsible on handling all the inter process communications
 * between the frontend to the electron backend.
 */

import { ipcOperations } from '@release-maestro/core'
import { BrowserWindow, ipcMain } from 'electron'
import { environment } from '../../environments/environment'
import { handle } from './desktop-ipc'

export default class ElectronEvents {
    static bootstrapElectronEvents(): Electron.IpcMain {
        return ipcMain
    }
}

// Retrieve app version
handle(ipcOperations.getAppVersion, () => {
    console.log(`Fetching application version... [v${environment.version}]`)

    return environment.version
})

handle(ipcOperations.minimizeWindow, event => {
    BrowserWindow.fromWebContents(event.sender)?.minimize()
})

handle(ipcOperations.toggleMaximizeWindow, event => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) return false

    if (window.isMaximized()) {
        window.unmaximize()
        return false
    }

    window.maximize()
    return true
})

handle(ipcOperations.closeWindow, event => {
    BrowserWindow.fromWebContents(event.sender)?.close()
})
