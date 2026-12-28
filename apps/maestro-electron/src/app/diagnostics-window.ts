import { app, BrowserWindow, screen, type Rectangle } from 'electron'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { showMainWindow } from './app-window'
import { nativeWindowBackgroundColor } from './design-tokens.generated'
import { rendererOrigin } from './renderer-protocol'
import { observeWindow } from './logging/window-events'
import { createMainLogger } from './logging/logger'

const log = createMainLogger('diagnostics')
const boundsSchema = z.object({
    x: z.int(),
    y: z.int(),
    width: z.int().positive(),
    height: z.int().positive(),
})
let viewer: BrowserWindow | null = null
let opening: Promise<void> | undefined
let saving = Promise.resolve()
export function diagnosticsWindow() {
    return viewer
}

export function visibleBounds(previous: unknown, primary: Rectangle, displays: Rectangle[]) {
    const saved = boundsSchema.safeParse(previous).data
    const display =
        saved &&
        displays.find(
            d =>
                saved.x >= d.x &&
                saved.x + 80 <= d.x + d.width &&
                saved.y >= d.y &&
                saved.y + 40 <= d.y + d.height,
        )
    const area = display ?? primary
    const width = Math.min(area.width, Math.max(720, saved?.width ?? 1060))
    const height = Math.min(area.height, Math.max(480, saved?.height ?? 740))
    const x =
        display && saved
            ? Math.min(saved.x, area.x + area.width - width)
            : area.x + Math.floor((area.width - width) / 2)
    const y =
        display && saved
            ? Math.min(saved.y, area.y + area.height - height)
            : area.y + Math.floor((area.height - height) / 2)
    return { x, y, width, height }
}

export function openDiagnostics() {
    if (opening) return opening
    if (viewer && !viewer.isDestroyed()) {
        if (viewer.isMinimized()) viewer.restore()
        viewer.focus()
        return Promise.resolve()
    }
    opening = createViewer().finally(() => {
        opening = undefined
    })
    return opening
}

let exiting = false
export function closeDiagnostics() {
    exiting = true
    viewer?.close()
    return saving
}

async function createViewer() {
    const { appPaths } = await import('./app-env')
    const location = () => join(appPaths.config, 'diagnostics-window.json')
    await saving
    const previous: unknown = await readFile(location(), 'utf8')
        .then(json => JSON.parse(json))
        .catch(() => undefined)
    if (exiting) return
    const bounds = visibleBounds(
        previous,
        screen.getPrimaryDisplay().workArea,
        screen.getAllDisplays().map(d => d.workArea),
    )
    const win = new BrowserWindow({
        ...bounds,
        minWidth: Math.min(bounds.width, 720),
        minHeight: Math.min(bounds.height, 480),
        title: 'Diagnostics',
        backgroundColor: nativeWindowBackgroundColor,
        show: false,
        webPreferences: {
            preload: join(__dirname, 'diagnostics.preload.js'),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
        },
    })
    viewer = win
    observeWindow(win, 'diagnostics')
    win.setMenu(null)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.on('will-redirect', event => event.preventDefault())
    win.on('page-title-updated', event => event.preventDefault())
    win.once('close', () => {
        const bounds = win.getNormalBounds()
        saving = mkdir(appPaths.config, { recursive: true, mode: 0o700 })
            .then(() => writeFile(location(), JSON.stringify(bounds), { mode: 0o600 }))
            .catch(() => log.warn('diagnostics.bounds.unavailable'))
    })
    win.once('closed', () => {
        if (viewer === win) viewer = null
    })
    win.once('ready-to-show', () => {
        if (!win.isDestroyed()) showMainWindow(win)
    })
    try {
        await win.loadURL(rendererOrigin(app.isPackaged) + '/')
    } catch (error) {
        if (!win.isDestroyed()) win.destroy()
        throw error
    }
}
