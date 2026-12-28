import { contextBridge, ipcRenderer } from 'electron'
import { viewerRequests, type ViewerApi } from '@release-maestro/core/desktop-api'

contextBridge.exposeInMainWorld('diagnostics', {
    read: cursor => ipcRenderer.invoke(viewerRequests.read.channel, cursor),
    pin: value => ipcRenderer.invoke(viewerRequests.pin.channel, value),
    logDiagnostic: entry => ipcRenderer.invoke(viewerRequests.logDiagnostic.channel, entry),
} satisfies ViewerApi)
