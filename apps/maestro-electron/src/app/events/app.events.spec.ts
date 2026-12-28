import { tmpdir } from 'node:os'
import { ipcOperations, viewerRequests } from '@release-maestro/core'
import { fromPartial } from '@total-typescript/shoehorn'
import { environment } from '../../environments/environment'
import { rendererAppPort } from '../constants'
import { DiContainer } from '../utils/dependency-injection.util'
import { EmailImportService } from '../services/feed/email-import.service'
import { LibraryFoldersService } from '../services/library/library-folders.service'
import { LibraryScanService } from '../services/library/library-scan.service'

const openExternal = jest.fn().mockResolvedValue(undefined)
const origin = `http://localhost:${rendererAppPort}`
const frame = { origin, url: `${origin}/` }
const sender = { mainFrame: frame }
const trustedEvent = { senderFrame: frame, sender }
const handle = jest.fn<void, [string, (event: unknown, url: unknown) => Promise<void>]>()
const on = jest.fn<void, [string, (...args: unknown[]) => void]>()
const mockApp = { isPackaged: false }
const diContainer = new DiContainer({ providers: [] })

jest.mock('electron', () => ({
    app: mockApp,
    ipcMain: { handle, on },
    shell: { openExternal },
}))
jest.mock('../../environments/environment', () => ({ environment: { production: false } }))
jest.mock('../di', () => ({ diContainer }))
jest.mock('../services/feed/email-import.service', () => ({
    EmailImportService: class EmailImportService {},
}))
jest.mock('../services/library/library-browse.repository', () => ({}))
jest.mock('../services/library/library-folders.service', () => ({
    LibraryFoldersService: class LibraryFoldersService {},
}))
jest.mock('../services/library/library-scan.service', () => ({
    LibraryScanService: class LibraryScanService {},
}))
jest.mock('../services/metadata/metadata.backend.service', () => ({}))
jest.mock('../services/settings.backend.service', () => ({}))

import App from '../app'
import './app.events'

App.mainWindow = fromPartial<Electron.BrowserWindow>({ webContents: sender })

describe.each([
    [ipcOperations.cancelEmailImport.channel, EmailImportService],
    [ipcOperations.cancelScan.channel, LibraryScanService],
] as const)('%s', (channel, provide) => {
    const handler = on.mock.calls.find(([name]) => name === channel)?.[1]
    if (!handler) throw new Error(`${channel} IPC handler was not registered`)

    it('cancels existing work and ignores cancellation after disposal', async () => {
        const cancel = jest.fn()
        const useFactory = jest.fn(() => ({ cancel }))
        diContainer.overrideProvider({ provide, useFactory })
        const starting = diContainer.get<object>(provide)
        await handler(trustedEvent)
        await starting
        await diContainer.destroy(provide)
        await handler(trustedEvent)
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(useFactory).toHaveBeenCalledTimes(1)
    })

    it('handles rejection when initialization failed before cancellation', async () => {
        const failure = new Error('initialization failed')
        diContainer.overrideProvider({ provide, useFactory: () => Promise.reject(failure) })
        const starting = expect(diContainer.get<object>(provide)).rejects.toBe(failure)
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        try {
            await handler(trustedEvent)
            await starting
            expect(report).toHaveBeenCalledWith(
                '[main:ipc] ipc.cancel.failed',
                expect.objectContaining({ errorName: 'Error' }),
            )
        } finally {
            report.mockRestore()
        }
    })
})

const openUrlHandler = (() => {
    const registration = handle.mock.calls.find(([channel]) => channel === 'open-url')
    // Fail loudly: with no handler the rejection cases below would pass without testing anything.
    if (!registration) throw new Error('open-url IPC handler was not registered')
    return registration[1]
})()

describe('open-url IPC boundary', () => {
    beforeEach(() => {
        openExternal.mockClear()
        jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })
    afterEach(() => jest.restoreAllMocks())

    it.each(['https://artist.bandcamp.com/album/release', 'http://example.com'])('opens %s', async url => {
        await openUrlHandler(trustedEvent, url)
        expect(openExternal).toHaveBeenCalledTimes(1)
        expect(openExternal).toHaveBeenCalledWith(url)
        expect(console.warn).not.toHaveBeenCalled()
    })

    it('rejects callers outside the app main frame', () => {
        expect(() => openUrlHandler({ sender, senderFrame: { ...frame } }, 'https://example.com')).toThrow(
            'Rejected IPC from an untrusted frame',
        )
        expect(openExternal).not.toHaveBeenCalled()
    })

    it('rejects a payload that is not a URL string', () => {
        expect(() => openUrlHandler(trustedEvent, {})).toThrow('Invalid IPC payload for open-url')
        expect(openExternal).not.toHaveBeenCalled()
    })

    it.each(['file:///tmp/music', 'javascript:alert(1)', 'custom-handler:command', 'invalid'])(
        'rejects %s',
        async url => {
            await openUrlHandler(trustedEvent, url)
            expect(openExternal).not.toHaveBeenCalled()
            expect(console.warn).toHaveBeenCalledWith('[main:external-url] external-url.refused', {})
        },
    )
})

it.each([
    { packaged: false, production: false, dev: '1', debug: true },
    { packaged: false, production: false, dev: '0', debug: false },
    { packaged: false, production: true, dev: '1', debug: false },
    { packaged: true, production: false, dev: '1', debug: false },
    { packaged: true, production: true, dev: '1', debug: false },
])(
    'registers the declared operations with packaged=$packaged, production=$production, ELECTRON_IS_DEV=$dev',
    ({ packaged, production, dev, debug }) => {
        const firstRequest = handle.mock.calls.length
        const firstCommand = on.mock.calls.length
        const env = jest.replaceProperty(process, 'env', { ...process.env, ELECTRON_IS_DEV: dev })
        mockApp.isPackaged = packaged
        try {
            jest.isolateModules(() => {
                jest.requireMock('../../environments/environment').environment.production = production
                jest.requireActual('./app.events')
                jest.requireActual('./electron.events')
            })
        } finally {
            mockApp.isPackaged = false
            env.restore()
        }

        const expected = [...Object.values(ipcOperations), ...Object.values(viewerRequests)].filter(
            operation => debug || !('developmentOnly' in operation && operation.developmentOnly),
        )
        const requests = handle.mock.calls
            .slice(firstRequest)
            .map(([channel]) => channel)
            .sort()
        // Keep this policy independent of the developmentOnly flags used to derive the API.
        if (!debug) {
            expect(requests).not.toContain(ipcOperations.pingMetadata.channel)
            expect(requests).not.toContain(ipcOperations.readMetadata.channel)
            expect(requests).not.toContain(ipcOperations.writeMetadata.channel)
        }
        expect(requests).toEqual(
            expected
                .filter(operation => operation.kind === 'request')
                .map(operation => operation.channel)
                .sort(),
        )
        expect(
            on.mock.calls
                .slice(firstCommand)
                .map(([channel]) => channel)
                .sort(),
        ).toEqual(
            expected
                .filter(operation => operation.kind === 'command')
                .map(operation => operation.channel)
                .sort(),
        )
    },
)

it.each([{ trigger: 'debug' }, { trigger: 'manual', paths: [tmpdir()] }])(
    'rejects a $trigger scan with development-only options in an unpackaged production build',
    async request => {
        const startScan = handle.mock.calls.find(
            ([channel]) => channel === ipcOperations.startScan.channel,
        )?.[1]
        if (!startScan) throw new Error('Scan handler was not registered')
        const production = jest.replaceProperty(environment, 'production', true)
        const lookup = jest.spyOn(diContainer, 'get')
        try {
            await expect(startScan(trustedEvent, request)).rejects.toThrow('only in development')
            expect(lookup).not.toHaveBeenCalled()
        } finally {
            lookup.mockRestore()
            production.restore()
        }
    },
)

it('lets the folder service validate relative paths from existing settings', async () => {
    const registration = handle.mock.calls.find(([channel]) => channel === 'library:validate-folders')
    if (!registration) throw new Error('Folder validation handler was not registered')
    const validate = jest.fn().mockResolvedValue([])
    diContainer.overrideProvider({ provide: LibraryFoldersService, useValue: { validate } })

    await registration[1](trustedEvent, { paths: ['Music', '/Volumes/Library'] })

    expect(validate).toHaveBeenCalledWith(['Music', '/Volumes/Library'])
})

it('rejects desktop requests from Diagnostics and viewer requests from the main window', async () => {
    const windows = await import('../diagnostics-window')
    const viewerFrame = { ...frame, isDestroyed: () => false }
    const viewerSender = { mainFrame: viewerFrame }
    const viewerEvent = { sender: viewerSender, senderFrame: viewerFrame }
    const pin = jest.fn()
    const viewer = jest
        .spyOn(windows, 'diagnosticsWindow')
        .mockReturnValue(
            fromPartial({ webContents: viewerSender, setAlwaysOnTop: pin, isAlwaysOnTop: () => true }),
        )
    try {
        const preview = handle.mock.calls.find(([name]) => name === viewerRequests.prepareReport.channel)?.[1]
        if (!preview) throw new Error('Missing report handler')
        const input = { scope: { type: 'all' }, includeRequests: false }
        expect(() => preview(trustedEvent, input)).toThrow('untrusted frame')
        expect(() => preview(viewerEvent, { ...input, path: '/private.jsonl' })).toThrow(
            'Invalid IPC payload',
        )
        expect(() =>
            preview(viewerEvent, { ...input, scope: { type: 'range', from: 100, until: 20 } }),
        ).toThrow('Invalid IPC payload')
        const handler = handle.mock.calls.find(([name]) => name === viewerRequests.pin.channel)?.[1]
        if (!handler) throw new Error('Missing pin handler')
        expect(() => handler(trustedEvent, true)).toThrow('untrusted frame')
        expect(() => handler({ ...viewerEvent, senderFrame: { ...frame } }, true)).toThrow('untrusted frame')
        expect(() => openUrlHandler(viewerEvent, 'https://example.com')).toThrow('untrusted frame')
        expect(() => handler(viewerEvent, 'yes')).toThrow('Invalid IPC payload')
        await handler(viewerEvent, true)
        expect(pin).toHaveBeenCalledTimes(1)
        const read = handle.mock.calls.find(([name]) => name === viewerRequests.read.channel)?.[1]
        if (!read) throw new Error('Missing read handler')
        const logs = jest
            .spyOn(await import('../logging/logger'), 'readLogPage')
            .mockRejectedValue(new Error('private/path'))
        try {
            const value = await read(viewerEvent, null)
            expect(value).toMatchObject({ pinned: true, logsUnavailable: true, active: [] })
            expect(JSON.stringify(value)).not.toContain('private')
        } finally {
            logs.mockRestore()
        }
    } finally {
        viewer.mockRestore()
    }
})
