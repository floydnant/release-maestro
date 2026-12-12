import { asAppIpcMain, parseDiagnosticEntry } from '@release-maestro/core'
import { app, dialog, ipcMain, shell } from 'electron'
import { mkdir, open } from 'node:fs/promises'
import {
    createMainLogger,
    initializeLogging,
    readDiagnosticLines,
    readDiagnosticPreview,
    writeDiagnosticEntry,
} from './logger'
import { environment } from '../../environments/environment'
import App from '../app'
import { appPaths } from '../app-env'

initializeLogging(appPaths.log, app.isPackaged)

const ipc = asAppIpcMain(ipcMain)

ipc.on('diagnostics:log', (_event, value) => {
    const entry = parseDiagnosticEntry(value)
    if (entry) writeDiagnosticEntry(entry, 'renderer')
})

app.on('render-process-gone', (_event, _webContents, details) => {
    createMainLogger('electron').error('renderer.process-gone', new Error(details.reason), {
        reason: details.reason,
        exitCode: details.exitCode,
    })
})
app.on('child-process-gone', (_event, details) => {
    createMainLogger('electron').warn('electron.child-process-gone', {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
    })
})

ipc.handle('diagnostics:preview', readDiagnosticPreview)

ipc.handle('diagnostics:open-folder', async () => {
    await mkdir(appPaths.log, { recursive: true })
    const error = await shell.openPath(appPaths.log)
    if (error) throw new Error(error)
})

ipc.handle('diagnostics:export', async () => {
    const options: Electron.SaveDialogOptions = {
        title: 'Export diagnostics',
        defaultPath: 'release-maestro-diagnostics.jsonl',
        filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
    }
    const result = App.mainWindow
        ? await dialog.showSaveDialog(App.mainWindow, options)
        : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null

    const header = JSON.stringify({
        time: new Date().toISOString(),
        level: 'info',
        source: 'diagnostics',
        event: 'diagnostics.exported',
        appVersion: environment.version,
        platform: process.platform,
    })
    const lines = await readDiagnosticLines()
    const file = await open(result.filePath, 'w', 0o600)
    try {
        await file.chmod(0o600)
        await file.writeFile(`${[header, ...lines].join('\n')}\n`)
    } finally {
        await file.close()
    }
    return result.filePath
})
