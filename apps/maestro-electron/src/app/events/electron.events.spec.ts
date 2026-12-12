import { EventEmitter } from 'node:events'
import { deferred } from '../../test/fixtures/deferred.fixture'
import { DiContainer } from '../utils/dependency-injection.util'

const mockIpcMain = Object.assign(new EventEmitter(), { handle: jest.fn() })
const mockExit = jest.fn<void, [number]>()
const mockDestroyAll = jest.fn<Promise<void>, []>()

jest.mock('electron', () => ({
    app: { exit: mockExit },
    BrowserWindow: {},
    ipcMain: mockIpcMain,
}))
jest.mock('../di', () => ({ diContainer: { destroyAll: mockDestroyAll } }))
jest.mock('../../environments/environment', () => ({ environment: { version: 'test' } }))

describe('quit IPC', () => {
    beforeEach(async () => {
        jest.resetModules()
        jest.resetAllMocks()
        mockIpcMain.removeAllListeners()
        await import('./electron.events')
        jest.useFakeTimers()
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    it('waits for teardown before exiting with the requested code', async () => {
        const finish = deferred()
        mockDestroyAll.mockReturnValue(finish.promise)

        mockIpcMain.emit('quit', {}, 17)
        await jest.advanceTimersByTimeAsync(0)
        expect(mockDestroyAll).toHaveBeenCalledTimes(1)
        expect(mockExit).not.toHaveBeenCalled()

        finish.resolve()
        await jest.advanceTimersByTimeAsync(0)
        expect(mockExit).toHaveBeenCalledWith(17)
        expect(mockExit).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    })

    it('keeps the first deadline and the requested exit code when global cleanup stalls', async () => {
        const { cleanupApplication } = await import('../app-shutdown')
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        const finish = deferred()
        const failure = new Error('late cleanup failure')
        const container = new DiContainer({ providers: [] })
        container.registerOnDestroy(async () => {
            await finish.promise
            throw failure
        })
        mockDestroyAll.mockImplementation(container.destroyAll.bind(container))

        const cleanup = cleanupApplication()
        expect(cleanupApplication()).toBe(cleanup)
        await jest.advanceTimersByTimeAsync(9_000)
        mockIpcMain.emit('quit', {}, 31)
        await jest.advanceTimersByTimeAsync(999)
        expect(mockExit).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)
        expect(mockExit).toHaveBeenCalledWith(31)
        expect(report).toHaveBeenCalledWith(
            '[main:app-shutdown] app.cleanup.timed-out',
            expect.objectContaining({ step: 'running global cleanup', timeoutMs: 10_000 }),
        )

        finish.resolve()
        await cleanup
        await jest.advanceTimersByTimeAsync(0)
        expect(report).toHaveBeenCalledWith(
            '[main:dependency-injection] di.cleanup.failed',
            expect.objectContaining({ errorMessage: failure.message }),
        )
        expect(mockExit).toHaveBeenCalledTimes(1)
        expect(mockDestroyAll).toHaveBeenCalledTimes(1)
    })

    it('logs cleanup failure and still exits with the requested code', async () => {
        const failure = new Error('database cleanup failed')
        mockDestroyAll.mockRejectedValue(failure)
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)

        mockIpcMain.emit('quit', {}, 23)
        await jest.advanceTimersByTimeAsync(0)

        expect(consoleError).toHaveBeenCalledWith(
            '[main:app-shutdown] app.cleanup.failed',
            expect.objectContaining({ errorName: 'Error', errorMessage: 'database cleanup failed' }),
        )
        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(mockExit).toHaveBeenCalledWith(23)
    })
})
