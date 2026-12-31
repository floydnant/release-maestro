import 'dotenv/config'
import './app/logging/logging.events'
import SquirrelEvents from './app/events/squirrel.events'
import ElectronEvents from './app/events/electron.events'
import UpdateEvents from './app/events/update.events'
import AppEvents from './app/events/app.events'
import { app, BrowserWindow, protocol } from 'electron'
import App from './app/app'
import { environment } from './environments/environment'
import { developmentAppName } from './app/constants'
import { cleanupApplication } from './app/app-shutdown'
import { rendererScheme } from './app/renderer-scheme'

protocol.registerSchemesAsPrivileged([
    {
        scheme: rendererScheme,
        privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
])
import { createMainLogger } from './app/logging/logger'

const log = createMainLogger('app')
log.info('app.start', { version: environment.version, platform: process.platform, packaged: app.isPackaged })

if (developmentAppName) app.setName(developmentAppName)

// handle setup events as quickly as possible
if (SquirrelEvents.handleEvents()) {
    // squirrel event handled (except first run event) and app will exit in 1000ms, so don't do anything else
    app.quit()
}

// bootstrap app
App.main(app, BrowserWindow)

ElectronEvents.bootstrapElectronEvents()
AppEvents.bootstrapAppEvents()

// initialize auto updater service
if (!App.isDevelopmentMode()) {
    UpdateEvents.initAutoUpdateService()
}

// Main-process services outlive windows. Electron does not await event handlers, so hold
// the first quit until cleanup finishes or the shared shutdown deadline expires.
let quitCleanup: Promise<void> | null = null
let quitAllowed = false
app.on('before-quit', event => {
    if (quitAllowed) return
    event.preventDefault()

    quitCleanup ??= cleanupApplication().finally(() => {
        quitAllowed = true
        app.quit()
    })
})
