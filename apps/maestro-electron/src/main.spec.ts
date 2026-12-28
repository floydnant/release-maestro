import { EventEmitter } from 'node:events'
import { DiContainer, PROVIDER_DESTROY } from './app/utils/dependency-injection.util'
import { deferred } from './test/fixtures/deferred.fixture'

const mockApp = Object.assign(new EventEmitter(), {
    quit: jest.fn(),
    setName: jest.fn(),
    isPackaged: false,
})
const mockDestroyAll = jest.fn<Promise<void>, []>()

jest.mock('./app/logging/logging.events', () => ({}))
const mockCloseDiagnostics = jest.fn<Promise<void>, []>()
jest.mock('./app/diagnostics-window', () => ({ closeDiagnostics: mockCloseDiagnostics }))
jest.mock('./environments/environment', () => ({ environment: { version: 'test' } }))
jest.mock('dotenv/config', () => ({}))
jest.mock('electron', () => ({
    app: mockApp,
    BrowserWindow: {},
    protocol: { registerSchemesAsPrivileged: jest.fn() },
}))
jest.mock('./app/app', () => ({
    __esModule: true,
    default: { main: jest.fn(), isDevelopmentMode: () => true },
}))
jest.mock('./app/constants', () => ({ developmentAppName: null }))
jest.mock('./app/events/squirrel.events', () => ({
    __esModule: true,
    default: { handleEvents: () => false },
}))
jest.mock('./app/events/electron.events', () => ({
    __esModule: true,
    default: { bootstrapElectronEvents: jest.fn() },
}))
jest.mock('./app/events/app.events', () => ({
    __esModule: true,
    default: { bootstrapAppEvents: jest.fn() },
}))
jest.mock('./app/events/update.events', () => ({
    __esModule: true,
    default: { initAutoUpdateService: jest.fn() },
}))
jest.mock('./app/di', () => ({ diContainer: { destroyAll: mockDestroyAll } }))

describe('main-process shutdown', () => {
    beforeEach(async () => {
        jest.resetModules()
        jest.resetAllMocks()
        mockApp.removeAllListeners()
        await import('./main')
        jest.useFakeTimers()
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    it('keeps services alive when the last macOS window closes', async () => {
        mockApp.emit('window-all-closed')
        await jest.advanceTimersByTimeAsync(0)

        expect(mockDestroyAll).not.toHaveBeenCalled()
    })

    it('holds repeated quit requests until the shared teardown finishes', async () => {
        const bounds = deferred()
        mockCloseDiagnostics.mockReturnValue(bounds.promise)
        const finish = deferred()
        mockDestroyAll.mockReturnValue(finish.promise)
        const event = { preventDefault: jest.fn() }

        mockApp.emit('before-quit', event)
        await jest.advanceTimersByTimeAsync(0)
        mockApp.emit('before-quit', event)
        expect(event.preventDefault).toHaveBeenCalledTimes(2)
        expect(mockApp.quit).not.toHaveBeenCalled()

        const finalQuit = { preventDefault: jest.fn() }
        mockApp.quit.mockImplementationOnce(() => mockApp.emit('before-quit', finalQuit))
        finish.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(mockDestroyAll).toHaveBeenCalledTimes(1)
        expect(mockCloseDiagnostics).toHaveBeenCalledTimes(1)
        expect(mockApp.quit).not.toHaveBeenCalled()
        bounds.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(mockApp.quit).toHaveBeenCalledTimes(1)
        expect(finalQuit.preventDefault).not.toHaveBeenCalled()
    })

    it('bounds the whole quit without closing a dependency under a stalled destroy hook', async () => {
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        const warning = jest.spyOn(console, 'warn').mockImplementation()
        const flush = jest.spyOn(await import('./app/logging/logger'), 'flushLogging')
        const ready = deferred()
        const drained = deferred()
        const close = jest.fn()
        class DatabaseClient {}
        class EmailImportService {}
        const container = new DiContainer({
            providers: [
                { provide: DatabaseClient, useValue: { [PROVIDER_DESTROY]: close } },
                {
                    provide: EmailImportService,
                    useFactory: async () => {
                        await ready.promise
                        return { [PROVIDER_DESTROY]: () => drained.promise }
                    },
                },
            ],
        })
        mockDestroyAll.mockImplementation(container.destroyAll.bind(container))
        await container.get(DatabaseClient)
        const initializing = container.get(EmailImportService)
        mockApp.emit('before-quit', { preventDefault: jest.fn() })

        await jest.advanceTimersByTimeAsync(6_000)
        ready.resolve()
        await initializing
        mockApp.emit('before-quit', { preventDefault: jest.fn() })
        await jest.advanceTimersByTimeAsync(3_750)
        expect(warning).toHaveBeenCalledWith('[main:app-shutdown] app.cleanup.stalled', {
            timeoutMs: 10000,
            step: "destroying 'EmailImportService'",
        })
        expect(flush).toHaveBeenCalledTimes(1)
        await jest.advanceTimersByTimeAsync(249)
        expect(mockApp.quit).not.toHaveBeenCalled()
        expect(report).not.toHaveBeenCalled()

        await jest.advanceTimersByTimeAsync(1)
        expect(mockApp.quit).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledWith(
            '[main:app-shutdown] app.cleanup.timed-out',
            expect.objectContaining({ timeoutMs: 10_000, step: "destroying 'EmailImportService'" }),
        )
        expect(flush).toHaveBeenCalledTimes(2)
        expect(close).not.toHaveBeenCalled()

        drained.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(close).toHaveBeenCalledTimes(1)
        expect(mockApp.quit).toHaveBeenCalledTimes(1)
        expect(mockDestroyAll).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    })

    it('keeps the original deadline when the diagnostic drive stalls', async () => {
        const logger = await import('./app/logging/logger')
        const stalled = deferred()
        jest.spyOn(logger, 'flushLogging').mockReturnValue(stalled.promise)
        const report = jest.spyOn(console, 'error').mockImplementation()
        mockDestroyAll.mockResolvedValue()
        mockApp.emit('before-quit', { preventDefault: jest.fn() })
        await jest.advanceTimersByTimeAsync(9999)
        expect(mockApp.quit).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)
        expect(mockApp.quit).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledWith('[main:app-shutdown] app.cleanup.timed-out', {
            step: 'flushing diagnostics',
            timeoutMs: 10000,
        })
        stalled.resolve()
    })

    it('still quits if dependency cleanup fails', async () => {
        const failure = new Error('database cleanup failed')
        mockDestroyAll.mockRejectedValue(failure)
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)

        mockApp.emit('before-quit', { preventDefault: jest.fn() })
        await jest.advanceTimersByTimeAsync(0)
        expect(report).toHaveBeenCalledWith(
            '[main:app-shutdown] app.cleanup.failed',
            expect.objectContaining({ errorName: 'Error' }),
        )
        expect(mockApp.quit).toHaveBeenCalledTimes(1)
    })
})
