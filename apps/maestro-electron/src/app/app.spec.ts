const mockGet = jest.fn()
jest.mock('./di', () => ({ diContainer: { get: mockGet } }))
jest.mock('./services/feed/email-import.service', () => ({ EmailImportService: class EmailImportService {} }))
const openExternal = jest.fn().mockResolvedValue(undefined)
const setWindowOpenHandler = jest.fn()
const onWebContents = jest.fn()
const mainWindow = {
    loadURL: jest.fn(),
    on: jest.fn(),
    once: jest.fn(),
    setMenu: jest.fn(),
    webContents: {
        on: onWebContents,
        setWindowOpenHandler,
    },
}
const BrowserWindow = jest.fn(() => mainWindow)

jest.mock('electron', () => ({
    app: { isPackaged: false },
    BrowserWindow,
    screen: {
        getPrimaryDisplay: () => ({ workAreaSize: { height: 800, width: 1200 } }),
    },
    session: { defaultSession: {} },
    shell: { openExternal },
}))
jest.mock('../environments/environment', () => ({
    environment: { production: false },
}))

import App from './app'
import { rendererAppPort } from './constants'

describe('App main window', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        App.mainWindow = null
    })

    it('opens links that request a new window in the native browser', () => {
        App['initMainWindow']()

        expect(setWindowOpenHandler).toHaveBeenCalledTimes(1)
        const handleWindowOpen = setWindowOpenHandler.mock.calls[0]![0]
        const result = handleWindowOpen({ url: 'https://artist.bandcamp.com/album/release' })

        expect(openExternal).toHaveBeenCalledWith('https://artist.bandcamp.com/album/release')
        expect(result).toEqual({ action: 'deny' })
    })

    it.each(['file:///tmp/private-file', 'not a URL'])('blocks an unsafe new-window URL: %s', url => {
        App['initMainWindow']()

        const handleWindowOpen = setWindowOpenHandler.mock.calls[0]![0]

        expect(handleWindowOpen({ url })).toEqual({ action: 'deny' })
        expect(openExternal).not.toHaveBeenCalled()
    })

    it('opens links that navigate the primary window in the native browser', () => {
        App['initMainWindow']()

        expect(onWebContents).toHaveBeenCalledWith('will-navigate', expect.any(Function))
        const handleNavigation = onWebContents.mock.calls.find(
            ([eventName]) => eventName === 'will-navigate',
        )![1]
        const event = { preventDefault: jest.fn() }
        handleNavigation(event, 'https://artist.bandcamp.com/album/release')

        expect(event.preventDefault).toHaveBeenCalledTimes(1)
        expect(openExternal).toHaveBeenCalledWith('https://artist.bandcamp.com/album/release')
    })

    it('allows dev renderer reloads to navigate the primary window', () => {
        App['initMainWindow']()

        const handleNavigation = onWebContents.mock.calls.find(
            ([eventName]) => eventName === 'will-navigate',
        )![1]
        const event = { preventDefault: jest.fn() }
        handleNavigation(event, `http://localhost:${rendererAppPort}/feed`)

        expect(event.preventDefault).not.toHaveBeenCalled()
        expect(openExternal).not.toHaveBeenCalled()
    })
})

it('restores a secondary display position or recenters in the remaining work area', async () => {
    const { visibleBounds } = await import('./diagnostics-window')
    const primary = { x: 0, y: 30, width: 1200, height: 800 }
    const secondary = { ...primary, x: -1200 }
    const previous = { x: -1000, y: 90, width: 900, height: 600 }
    expect(visibleBounds(previous, primary, [primary, secondary])).toEqual(previous)
    expect(visibleBounds(previous, primary, [primary])).toEqual({ x: 150, y: 130, width: 900, height: 600 })
})

it('only checks for a due import on external activation with the main window focused', async () => {
    const { EventEmitter } = await import('node:events')
    const { fromPartial } = await import('@total-typescript/shoehorn')
    const events = new EventEmitter()
    const resume = jest.fn()
    mockGet.mockResolvedValue({ start: resume })
    const isFocused = jest.fn(() => false)
    try {
        App.main(fromPartial(events), fromPartial({}))
        App.mainWindow = fromPartial({ isFocused })
        events.emit('did-become-active')
        await new Promise(resolve => setImmediate(resolve))
        expect(resume).not.toHaveBeenCalled()
        isFocused.mockReturnValue(true)
        events.emit('browser-window-focus')
        await new Promise(resolve => setImmediate(resolve))
        expect(resume).not.toHaveBeenCalled()
        events.emit('did-become-active')
        await new Promise(resolve => setImmediate(resolve))
        expect(resume).toHaveBeenCalledTimes(1)
        expect(resume).toHaveBeenCalledWith('auto')
        expect(mockGet).toHaveBeenCalledTimes(1)
        isFocused.mockReturnValueOnce(true).mockReturnValue(false)
        events.emit('did-become-active')
        await new Promise(resolve => setImmediate(resolve))
        expect(mockGet).toHaveBeenCalledTimes(2)
        expect(resume).toHaveBeenCalledTimes(1)
    } finally {
        App.mainWindow = null
    }
})
