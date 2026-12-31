import { app } from 'electron'
import { join } from 'node:path'
import { createMainLogger, initializeLogging } from './logger'
import { environment } from '../../environments/environment'
import { appPaths } from '../app-env'
import { observeWindow } from './window-events'

initializeLogging(
    appPaths.log,
    app.isPackaged,
    environment.version,
    appPaths.config,
    join(appPaths.resources, 'docs/diagnostics/README.md'),
)

app.on('browser-window-created', (_event, window) => observeWindow(window))
app.on('child-process-gone', (_event, details) => {
    createMainLogger('electron').warn('electron.child-process-gone', {
        reason: details.reason,
        exitCode: details.exitCode,
    })
})
