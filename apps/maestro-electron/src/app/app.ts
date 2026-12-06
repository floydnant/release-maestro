import { app, BrowserWindow, screen, session } from 'electron'
import { join } from 'path'
import { environment } from '../environments/environment'
import { showMainWindow } from './app-window'
import { developmentAppName } from './constants'
import { nativeWindowBackgroundColor } from './design-tokens.generated'
import { configurePermissionPolicy } from './permissions'
import { openUrlInNativeBrowser } from './external-url'
import { configureRendererProtocol, isRendererUrl, rendererOrigin } from './renderer-protocol'

export default class App {
    // Keep a global reference of the window object, if you don't, the window will
    // be closed automatically when the JavaScript object is garbage collected.
    static mainWindow: Electron.BrowserWindow | null = null
    static application: Electron.App
    static BrowserWindow: typeof BrowserWindow

    public static isDevelopmentMode() {
        const isEnvironmentSet: boolean = 'ELECTRON_IS_DEV' in process.env
        const getFromEnvironment: boolean = parseInt(process.env.ELECTRON_IS_DEV || '0', 10) === 1

        return isEnvironmentSet ? getFromEnvironment : !environment.production
    }

    private static onWindowAllClosed() {
        if (process.platform !== 'darwin') {
            App.application.quit()
        }
    }

    private static onClose() {
        // Dereference the window object, usually you would store windows
        // in an array if your app supports multi windows, this is the time
        // when you should delete the corresponding element.
        App.mainWindow = null
    }

    private static async onReady() {
        // This method will be called when Electron has finished
        // initialization and is ready to create browser windows.
        // Some APIs can only be used after this event occurs.

        // Initialize DI container and services
        try {
            await App.initializeServices()
        } catch (error) {
            console.error('Failed to initialize services:', error)
        }

        // Added delay to fix black background issue (from original code).
        setTimeout(() => {
            if (App.mainWindow) return
            App.initMainWindow()
            App.loadMainWindow()
            App.startLibraryStartupScan()
        }, 400)
    }

    /**
     * Kick off the idempotent startup rescan of the configured library folders.
     * No-ops (idle status) when no folders are configured, so first-run onboarding
     * never competes with it. The renderer syncs via `library:get-scan-status`.
     */
    private static startLibraryStartupScan() {
        void (async () => {
            const { diContainer } = await import('./di')
            const { LibraryScanService } = await import('./services/library/library-scan.service')
            const scanService = await diContainer.get(LibraryScanService)
            await scanService.startScan('startup')
        })().catch(error => console.error('Failed to start library startup scan:', error))
    }

    private static async initializeServices() {
        // Import and initialize DI container
        const { diContainer } = await import('./di')
        const { DatabaseClient } = await import('./database/database.client')
        const { SettingsBackendService } = await import('./services/settings.backend.service')

        // Initialize core services
        await diContainer.get(DatabaseClient)
        await diContainer.get(SettingsBackendService)
        // The container caches only finished instances, so the first two import requests (app start
        // and window focus) would each build their own service and their own running-import guard
        const { EmailImportService } = await import('./services/feed/email-import.service')
        await diContainer.get(EmailImportService)

        console.log('Services initialized successfully')
    }

    private static onActivate() {
        // On macOS it's common to re-create a window in the app when the
        // dock icon is clicked and there are no other windows open.
        if (App.mainWindow === null) {
            App.onReady()
        }
    }

    private static initMainWindow() {
        const size = screen.getPrimaryDisplay().workAreaSize

        // Create the browser window with settings similar to old app
        App.mainWindow = new BrowserWindow({
            x: 0,
            y: 0,
            width: size.width,
            height: size.height,
            minWidth: 960,
            minHeight: 640,
            frame: false,
            titleBarStyle: 'hidden',
            trafficLightPosition: { x: 10, y: 9 },
            ...(developmentAppName ? { title: developmentAppName } : {}),
            backgroundColor: nativeWindowBackgroundColor,
            show: false,
            webPreferences: {
                nodeIntegration: false,
                allowRunningInsecureContent: false,
                contextIsolation: true,
                sandbox: true,
                webSecurity: true,
                backgroundThrottling: false,
                preload: join(__dirname, 'main.preload.js'),
                additionalArguments: app.isPackaged ? [] : ['--release-maestro-debug'],
            },
        })
        App.mainWindow.setMenu(null)

        if (developmentAppName) {
            App.mainWindow.on('page-title-updated', event => event.preventDefault())
        }

        // if main window is ready to show, close the splash window and show the main window
        App.mainWindow.once('ready-to-show', () => {
            if (App.mainWindow) {
                showMainWindow(App.mainWindow)
            }
        })

        App.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
            openUrlInNativeBrowser(url)
            return { action: 'deny' }
        })
        const restrictNavigation = (event: Electron.Event, url: string) => {
            if (isRendererUrl(url, app.isPackaged)) return

            event.preventDefault()
            openUrlInNativeBrowser(url)
        }
        App.mainWindow.webContents.on('will-navigate', restrictNavigation)
        App.mainWindow.webContents.on('will-redirect', restrictNavigation)

        // Emitted when the window is closed.
        App.mainWindow.on('closed', () => {
            // Dereference the window object, usually you would store windows
            // in an array if your app supports multi windows, this is the time
            // when you should delete the corresponding element.
            App.mainWindow = null
        })
    }

    private static loadMainWindow() {
        void App.mainWindow?.loadURL(`${rendererOrigin(app.isPackaged)}/`)
    }

    static main(app: Electron.App, browserWindow: typeof BrowserWindow) {
        // we pass the Electron.App object and the
        // Electron.BrowserWindow into this function
        // so this class has no dependencies. This
        // makes the code easier to write tests for

        App.BrowserWindow = browserWindow
        App.application = app

        App.application.on('window-all-closed', App.onWindowAllClosed) // Quit when all windows are closed.
        App.application.once('ready', () => {
            configurePermissionPolicy(session.defaultSession)
            configureRendererProtocol(session.defaultSession, app.isPackaged)
            void App.onReady()
        })
        App.application.on('activate', App.onActivate) // App is activated
    }
}
