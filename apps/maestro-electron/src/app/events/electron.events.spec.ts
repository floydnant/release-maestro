import { EventEmitter } from 'node:events'
import { deferred } from '../../test/fixtures/deferred.fixture'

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
    beforeEach(() => {
        jest.resetModules()
        jest.resetAllMocks()
        mockIpcMain.removeAllListeners()
        mockDestroyAll.mockResolvedValue(undefined)
    })

    afterEach(() => jest.restoreAllMocks())

    const holdTeardown = () => {
        const started = deferred()
        const finish = deferred()
        mockDestroyAll.mockImplementation(() => {
            started.resolve()
            return finish.promise
        })
        return { started: started.promise, finish: finish.resolve }
    }

    it('waits for teardown before exiting with the requested code', async () => {
        await import('./electron.events')
        const teardown = holdTeardown()
        const exited = deferred()
        mockExit.mockImplementation(exited.resolve)

        mockIpcMain.emit('quit', {}, 17)
        await teardown.started
        expect(mockExit).not.toHaveBeenCalled()

        teardown.finish()
        await exited.promise
        expect(mockExit).toHaveBeenCalledWith(17)
        expect(mockExit).toHaveBeenCalledTimes(1)
    })

    it('logs cleanup failure and still exits with the requested code', async () => {
        await import('./electron.events')
        const failure = new Error('database cleanup failed')
        mockDestroyAll.mockRejectedValue(failure)
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        const exited = deferred()
        mockExit.mockImplementation(exited.resolve)

        mockIpcMain.emit('quit', {}, 23)
        await exited.promise

        expect(consoleError).toHaveBeenCalledWith('Error during cleanup:', failure)
        expect(consoleError).toHaveBeenCalledTimes(1)
        expect(mockExit).toHaveBeenCalledWith(23)
    })

    it('joins cleanup already requested by an ordinary quit', async () => {
        await import('./electron.events')
        const { cleanupApplication } = await import('../app-shutdown')
        const teardown = holdTeardown()
        const exited = deferred()
        mockExit.mockImplementation(exited.resolve)

        const firstCleanup = cleanupApplication()
        expect(cleanupApplication()).toBe(firstCleanup)
        mockIpcMain.emit('quit', {}, 31)
        await teardown.started
        expect(mockExit).not.toHaveBeenCalled()

        teardown.finish()
        await Promise.all([firstCleanup, exited.promise])

        expect(mockDestroyAll).toHaveBeenCalledTimes(1)
        expect(mockExit).toHaveBeenCalledWith(31)
    })
})
