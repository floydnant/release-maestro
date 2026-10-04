import { LibraryIpcChannel } from '@release-maestro/core'
import { DiContainer } from '../utils/dependency-injection.util'
import { EmailImportService } from '../services/feed/email-import.service'
import { LibraryScanService } from '../services/library/library-scan.service'

const openExternal = jest.fn().mockResolvedValue(undefined)
const handle = jest.fn<void, [string, (event: unknown, url: string) => Promise<void>]>()
const on = jest.fn<void, [string, () => Promise<void>]>()
const diContainer = new DiContainer({ providers: [] })

jest.mock('electron', () => ({
    ipcMain: { handle, on },
    shell: { openExternal },
}))
// app.events registers every handler on import.
jest.mock('../app', () => ({ __esModule: true, default: {} }))
jest.mock('../di', () => ({ diContainer }))
jest.mock('../services/feed/email-import.service', () => ({
    EmailImportService: class EmailImportService {},
}))
jest.mock('../services/library/library-browse.repository', () => ({}))
jest.mock('../services/library/library-folders.service', () => ({}))
jest.mock('../services/library/library-scan.service', () => ({
    LibraryScanService: class LibraryScanService {},
}))
jest.mock('../services/metadata/metadata.backend.service', () => ({}))
jest.mock('../services/settings.backend.service', () => ({}))

import './app.events'

describe.each([
    ['email-import-abort', EmailImportService],
    [LibraryIpcChannel.cancelScan, LibraryScanService],
] as const)('%s', (channel, provide) => {
    const handler = on.mock.calls.find(([name]) => name === channel)?.[1]
    if (!handler) throw new Error(`${channel} IPC handler was not registered`)

    it('cancels existing work and ignores cancellation after disposal', async () => {
        const cancel = jest.fn()
        const useFactory = jest.fn(() => ({ cancel }))
        diContainer.overrideProvider({ provide, useFactory })
        const starting = diContainer.get<object>(provide)
        await handler()
        await starting
        await diContainer.destroy(provide)
        await handler()
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(useFactory).toHaveBeenCalledTimes(1)
    })

    it('handles rejection when initialization failed before cancellation', async () => {
        const failure = new Error('initialization failed')
        diContainer.overrideProvider({ provide, useFactory: () => Promise.reject(failure) })
        const starting = expect(diContainer.get<object>(provide)).rejects.toBe(failure)
        const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        try {
            await handler()
            await starting
            expect(report).toHaveBeenCalledWith(
                '[main:ipc] ipc.cancel.failed',
                expect.objectContaining({ provider: provide.name, errorMessage: failure.message }),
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
        await openUrlHandler({}, url)
        expect(openExternal).toHaveBeenCalledTimes(1)
        expect(openExternal).toHaveBeenCalledWith(url)
        expect(console.warn).not.toHaveBeenCalled()
    })

    it.each(['file:///tmp/music', 'javascript:alert(1)', 'custom-handler:command', 'invalid'])(
        'rejects %s',
        async url => {
            await openUrlHandler({}, url)
            expect(openExternal).not.toHaveBeenCalled()
            expect(console.warn).toHaveBeenCalledWith('[main:external-url] external-url.refused', {})
        },
    )
})
