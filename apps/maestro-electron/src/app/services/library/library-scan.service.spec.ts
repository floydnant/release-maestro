import { coverArtUrl } from '../../cover-art-url'
import { Subject } from 'rxjs'
import { fromPartial } from '@total-typescript/shoehorn'
import { ApplicationError, LibraryFolderValidation, LibraryScanUpdate } from '@release-maestro/core'
import { deferred } from '../../../test/fixtures/deferred.fixture'
import { PROVIDER_DESTROY } from '../../utils/dependency-injection.util'
import { InMemoryStore } from '../../utils/persistent-store.util'
import { LibraryScanService, LibraryScanState } from './library-scan.service'

jest.mock('electron', () => ({
    BrowserWindow: { getAllWindows: () => [] },
}))

const availableFolder = (path: string): LibraryFolderValidation => ({
    path,
    canonicalPath: path,
    available: true,
})

describe('LibraryScanService', () => {
    let updates$: Subject<LibraryScanUpdate>
    let backend: { scan: jest.Mock }
    let folders: { validate: jest.Mock }
    let settings: { getSettings: jest.Mock }
    let stateStore: InMemoryStore<LibraryScanState>
    let service: LibraryScanService

    beforeEach(() => {
        jest.useFakeTimers()
        updates$ = new Subject<LibraryScanUpdate>()
        backend = { scan: jest.fn(() => updates$.asObservable()) }
        folders = {
            validate: jest.fn((paths: string[]) => Promise.resolve(paths.map(availableFolder))),
        }
        settings = { getSettings: jest.fn(() => ({ library: { folders: ['/music'] } })) }
        stateStore = new InMemoryStore<LibraryScanState>()
        service = new LibraryScanService(
            fromPartial(backend),
            fromPartial(settings),
            fromPartial(folders),
            stateStore,
        )
    })

    afterEach(() => {
        jest.useRealTimers()
    })

    it('stays idle when no folders are configured and never touches the pipeline', async () => {
        settings.getSettings.mockReturnValue({ library: { folders: [] } })

        const status = await service.startScan('startup')

        expect(status.phase).toBe('idle')
        expect(folders.validate).not.toHaveBeenCalled()
        expect(backend.scan).not.toHaveBeenCalled()
    })

    it('scans the reachable folders and reports the unreachable ones', async () => {
        settings.getSettings.mockReturnValue({ library: { folders: ['/music', '/usb/drive'] } })
        folders.validate.mockResolvedValue([
            availableFolder('/music'),
            { path: '/usb/drive', canonicalPath: '/usb/drive', available: false, error: 'not found' },
        ])

        const status = await service.startScan('startup')

        // The unplugged drive is dropped from the walk, not treated as fatal.
        expect(backend.scan).toHaveBeenCalledWith(['/music'], expect.anything(), true, ['/usb/drive'])
        expect(status.phase).toBe('discovering')
        expect(status.scannedFolders).toEqual(['/music'])
        expect(status.unavailableFolders).toEqual(['/usb/drive'])
    })

    it('still scans when every folder is unavailable, so the library reconciles to missing', async () => {
        settings.getSettings.mockReturnValue({ library: { folders: ['/usb/drive'] } })
        folders.validate.mockResolvedValue([
            { path: '/usb/drive', canonicalPath: '/usb/drive', available: false, error: 'not found' },
        ])

        const status = await service.startScan('startup')

        // An empty walk discovers nothing, which is what marks everything missing.
        expect(backend.scan).toHaveBeenCalledWith([], expect.anything(), true, ['/usb/drive'])
        expect(status.scannedFolders).toEqual([])
        expect(status.unavailableFolders).toEqual(['/usb/drive'])
    })

    it('scans canonical folders and omits folders nested under another folder', async () => {
        settings.getSettings.mockReturnValue({ library: { folders: ['/link', '/music/albums', '/music'] } })
        folders.validate.mockResolvedValue([
            { path: '/link', canonicalPath: '/music', available: true },
            {
                path: '/music/albums',
                canonicalPath: '/music/albums',
                available: true,
                nestedUnder: '/music',
            },
            { path: '/music', canonicalPath: '/music', available: true, nestedUnder: '/music' },
        ])

        const status = await service.startScan('startup')

        expect(backend.scan).toHaveBeenCalledWith(['/music'], expect.anything(), true, [])
        expect(status.scannedFolders).toEqual(['/music'])
    })

    it('a background startup rescan attaches to the active scan', async () => {
        const first = await service.startScan('manual', ['/music'])
        const second = await service.startScan('startup')

        expect(second).toBe(first)
        expect(backend.scan).toHaveBeenCalledTimes(1)
    })

    it('a user-initiated scan takes over the running scan', async () => {
        const running = await service.startScan('startup')
        const runningSignal = backend.scan.mock.calls[0][1] as AbortSignal
        const aborted = new Promise<void>(resolve => runningSignal.addEventListener('abort', () => resolve()))

        const takeover = service.startScan('manual', ['/other'])
        await aborted
        // The real engine unwinds its stream once aborted; the restart gets a fresh one.
        const abortedUpdates$ = updates$
        updates$ = new Subject<LibraryScanUpdate>()
        abortedUpdates$.complete()
        const second = await takeover

        expect(running.phase).toBe('cancelled')
        expect(second.scanId).not.toBe(running.scanId)
        expect(second.phase).toBe('discovering')
        expect(backend.scan).toHaveBeenCalledTimes(2)
        expect(backend.scan).toHaveBeenLastCalledWith(['/other'], expect.anything(), true, [])
    })

    it('a cancel during folder validation is not lost', async () => {
        let releaseValidation = (): void => undefined
        const validationStarted = new Promise<void>(started => {
            folders.validate.mockImplementation(
                () =>
                    new Promise(resolve => {
                        releaseValidation = () => resolve([availableFolder('/music')])
                        started()
                    }),
            )
        })

        const starting = service.startScan('manual', ['/music'])
        await validationStarted
        service.cancel()
        releaseValidation()
        const status = await starting

        expect(status.phase).toBe('cancelled')
        expect(status.terminal).toMatchObject({ outcome: 'cancelled', error: null })
        expect(backend.scan).not.toHaveBeenCalled()
    })

    it('does not start discovery after shutdown while validation and a takeover are pending', async () => {
        const validation = deferred()
        folders.validate.mockImplementationOnce(() =>
            validation.promise.then(() => [availableFolder('/music')]),
        )
        const starting = service.startScan('startup')
        await jest.advanceTimersByTimeAsync(0)
        expect(folders.validate).toHaveBeenCalledTimes(1)
        const queued = service.startScan('manual', ['/other'])

        const shutdown = service[PROVIDER_DESTROY]()
        validation.resolve()
        expect((await starting).phase).toBe('cancelled')
        await expect(queued).rejects.toThrow(/shutting down/)
        await shutdown
        expect(backend.scan).not.toHaveBeenCalled()
    })

    it('aborts an active scan and waits for its stream to finish on shutdown', async () => {
        const running = await service.startScan('startup')
        const signal = backend.scan.mock.calls[0][1] as AbortSignal
        const drained = jest.fn()
        const shutdown = service[PROVIDER_DESTROY]().then(drained)
        await jest.advanceTimersByTimeAsync(0)
        expect(signal.aborted).toBe(true)
        expect(drained).not.toHaveBeenCalled()

        updates$.complete()
        await shutdown
        expect(running.phase).toBe('cancelled')
    })

    it('a completed scan produces a full terminal result and persists only the aggregate', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        const warnings = jest.spyOn(console, 'warn').mockImplementation()
        const info = jest.spyOn(console, 'info').mockImplementation()

        updates$.next({ phase: 'discovery', discovered: 3, new: 2, changed: 0, unchanged: 1 })
        // Failure during discovery…
        updates$.next({ phase: 'itemError', path: '/music/locked.flac', error: 'EACCES' })
        updates$.next({ phase: 'started', total: 2, refreshTotal: 0 })
        // …and a failure during the read phase stay separately counted.
        updates$.next({
            phase: 'itemError',
            path: '/music/corrupt.mp3',
            code: 'PARSE_FAILED',
            error: 'bad frame',
        })
        updates$.next({ phase: 'progress', done: 2, total: 2 })
        updates$.next({
            phase: 'completed',
            count: 1,
            total: 3,
            unchanged: 1,
            changed: 0,
            new: 2,
            missing: 0,
            errors: 2,
        })
        updates$.complete()

        expect(status.phase).toBe('completed')
        expect(status.terminal).toMatchObject({
            outcome: 'completed',
            discovered: 3,
            discoveryFailureCount: 1,
            readFailureCount: 1,
            failuresTruncated: false,
            error: null,
        })
        expect(status.terminal?.failures).toEqual([
            { stage: 'discovery', path: '/music/locked.flac', message: 'EACCES' },
            { stage: 'read', path: '/music/corrupt.mp3', code: 'PARSE_FAILED', message: 'bad frame' },
        ])
        // Persisted: aggregate only, never the failure details.
        expect(stateStore.get('lastScan')).toMatchObject({ total: 3, errors: 2 })
        expect(JSON.stringify(stateStore.get('lastScan'))).not.toContain('corrupt.mp3')
        expect(warnings).toHaveBeenCalledWith(
            '[main:library-scan] library.scan.finished',
            expect.objectContaining({ outcome: 'completed', discoveryFailureCount: 1, readFailureCount: 1 }),
        )
        expect(info).toHaveBeenCalledWith(
            '[main:library-scan] library.scan.read-errors',
            expect.objectContaining({ scanId: status.scanId, errorCode: 'PARSE_FAILED', count: 1 }),
        )
        expect(JSON.stringify([warnings.mock.calls, info.mock.calls])).not.toMatch(
            /locked.flac|corrupt.mp3|bad frame/,
        )
        warnings.mockRestore()
        info.mockRestore()

        updates$ = new Subject<LibraryScanUpdate>()
        await service.startScan('manual', ['/music'])
        expect(backend.scan).toHaveBeenLastCalledWith(['/music'], expect.anything(), false, [])
    })

    it('previews the folder image and counts an artwork-only read when caching embedded art fails', async () => {
        const status = await service.startScan('startup', ['/music'])
        updates$.next({ phase: 'started', total: 1, refreshTotal: 0 })
        updates$.next({
            phase: 'item',
            metadata: fromPartial({
                coverPath: '/music/front.jpg',
                coverError: { path: '/cache/b.png', message: 'write blocked' },
            }),
        })
        updates$.next({ phase: 'coverError', path: '/cache/b.png', error: 'write blocked' })
        updates$.next({ phase: 'completed', count: 1, total: 1, errors: 0, artworkOnly: 1 })
        updates$.complete()
        expect(service.getSnapshot().albums).toMatchObject([{ coverUrl: coverArtUrl('/music/front.jpg') }])
        expect(status.terminal).toMatchObject({ imported: 1, artworkOnly: 1, coverFailureCount: 1 })
    })

    it('counts artwork failures separately before and after deep read and persists their aggregate', async () => {
        const status = await service.startScan('manual', ['/music'])
        updates$.next({ phase: 'coverError', path: '/cache/a.png', error: 'inspection blocked' })
        updates$.next({ phase: 'started', total: 1, refreshTotal: 0 })
        updates$.next({
            phase: 'item',
            metadata: fromPartial({
                coverPath: '/cache/b.png',
                coverError: { path: '/cache/b.png', message: 'write blocked' },
            }),
        })
        updates$.next({ phase: 'coverError', path: '/cache/b.png', error: 'write blocked' })
        updates$.next({ phase: 'progress', done: 1, total: 1 })
        updates$.next({ phase: 'completed', count: 1, total: 1, errors: 0 })
        updates$.complete()
        expect(status).toMatchObject({ imported: 1, failedFiles: 0, coverFailureCount: 2 })
        expect(status.terminal).toMatchObject({
            imported: 1,
            discoveryFailureCount: 0,
            readFailureCount: 0,
            coverFailureCount: 2,
            failuresTruncated: false,
            failures: [
                { stage: 'cover', path: '/cache/a.png', message: 'inspection blocked' },
                { stage: 'cover', path: '/cache/b.png', message: 'write blocked' },
            ],
        })
        expect(stateStore.get('lastScan')).toMatchObject({ count: 1, errors: 0, coverFailureCount: 2 })
        expect(service.getSnapshot().albums).toEqual([])
    })

    it('publishes the final classification after discovery paths reconcile as moves', async () => {
        const status = await service.startScan('manual', ['/music'])
        updates$.next({ phase: 'discovery', discovered: 2, new: 1, changed: 0, unchanged: 1 })
        updates$.next({
            phase: 'completed',
            count: 1,
            total: 2,
            new: 0,
            changed: 1,
            unchanged: 1,
            missing: 0,
        })
        updates$.complete()
        expect(status).toMatchObject({ new: 0, changed: 1, unchanged: 1 })
        expect(status.terminal).toMatchObject({ new: 0, changed: 1, unchanged: 1, missing: 0 })
        expect(stateStore.get('lastScan')).toMatchObject({ new: 0, changed: 1, unchanged: 1 })
    })

    it('an aborted scan terminates as cancelled, not failed', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        updates$.next({ phase: 'discovery', discovered: 5, new: 5, changed: 0, unchanged: 0 })

        service.cancel()
        updates$.complete() // aborted scans complete without a `completed` update

        expect(status.phase).toBe('cancelled')
        expect(status.terminal).toMatchObject({ outcome: 'cancelled', error: null })
        expect(stateStore.get('lastScan')).toBeUndefined()
    })

    it('a stream error terminates as failed with a structured error', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        const errorLog = jest.spyOn(console, 'error').mockImplementation()

        updates$.error(new Error('SQLITE_FULL: database or disk is full'))

        expect(status.phase).toBe('failed')
        expect(status.terminal).toMatchObject({
            outcome: 'failed',
            error: { code: 'SCAN_ERROR', message: 'SQLITE_FULL: database or disk is full' },
        })
        expect(errorLog).toHaveBeenCalledWith(
            '[main:library-scan] library.scan.finished',
            expect.objectContaining({ outcome: 'failed' }),
            expect.any(Error),
        )
        errorLog.mockRestore()
    })

    it('retains the worker error code even though the UI reports a generic scan error', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        const errorLog = jest.spyOn(console, 'error').mockImplementation()
        const error = new ApplicationError(
            'INVALID_EXTRACTOR_VERSION',
            'metadata-engine returned an invalid extractor version',
        )
        updates$.error(error)
        expect(status.terminal?.error?.code).toBe('SCAN_ERROR')
        expect(errorLog).toHaveBeenCalledWith(
            '[main:library-scan] library.scan.finished',
            expect.objectContaining({ appCode: 'INVALID_EXTRACTOR_VERSION' }),
            error,
        )
        errorLog.mockRestore()
    })
    it('keeps a private database path out of the failed scan log', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        const errorLog = jest.spyOn(console, 'error').mockImplementation()
        const message = 'SQLITE_CANTOPEN: unable to open /Users/alice/Private Music/db.sqlite'

        updates$.error(new Error(message))

        expect(status.terminal?.error?.message).toBe(message)
        expect(errorLog).toHaveBeenCalledWith(
            '[main:library-scan] library.scan.finished',
            expect.objectContaining({ outcome: 'failed' }),
            expect.any(Error),
        )
        expect(JSON.stringify(errorLog.mock.calls.map(call => call[1]))).not.toContain('Private Music')
        errorLog.mockRestore()
    })

    it('bumps the revision monotonically with every mutation', async () => {
        const status = await service.startScan('onboarding', ['/music'])
        const initial = status.revision

        updates$.next({ phase: 'discovery', discovered: 1, new: 1, changed: 0, unchanged: 0 })
        const afterDiscovery = status.revision
        updates$.next({ phase: 'started', total: 1, refreshTotal: 0 })

        expect(afterDiscovery).toBeGreaterThan(initial)
        expect(status.revision).toBeGreaterThan(afterDiscovery)
    })

    it('a new scan can start after the previous one terminated', async () => {
        await service.startScan('onboarding', ['/music'])
        updates$.complete() // terminates (cancelled/failed path)

        updates$ = new Subject<LibraryScanUpdate>()
        const second = await service.startScan('manual', ['/music'])

        expect(second.phase).toBe('discovering')
        expect(backend.scan).toHaveBeenCalledTimes(2)
        expect(backend.scan).toHaveBeenLastCalledWith(['/music'], expect.anything(), true, [])
    })
})
