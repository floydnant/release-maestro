import { TestBed } from '@angular/core/testing'
import { LibraryScanSnapshot, LibraryScanStatus, LibraryScanStatusEvent } from '@release-maestro/core'
import { Subject } from 'rxjs'
import { ElectronService } from './electron/electron.service'
import { LibraryService } from './library.service'

const status = (
    scanId: number,
    revision: number,
    overrides: Partial<LibraryScanStatus> = {},
): LibraryScanStatus => ({
    scanId,
    revision,
    trigger: 'startup',
    phase: 'reading',
    scannedFolders: ['/music'],
    unavailableFolders: [],
    startedAt: 1_000,
    finishedAt: null,
    discovered: 0,
    new: 0,
    changed: 0,
    unchanged: 0,
    refreshTotal: 0,
    readDone: 0,
    readTotal: 10,
    imported: 0,
    failedFiles: 0,
    coverFailureCount: 0,
    normalizationIssues: 0,
    terminal: null,
    ...overrides,
})

const album = (coverUrl: string) => ({ albumTitle: null, artist: null, coverUrl })

describe('LibraryService snapshot/event ordering', () => {
    let scanEvents: Subject<LibraryScanStatusEvent>
    const pushEvent = (event: LibraryScanStatusEvent) => scanEvents.next(event)
    let resolveSnapshot: (snapshot: LibraryScanSnapshot) => void

    const api = {
        get scanStatus$() {
            return scanEvents.asObservable()
        },
        startScan: jest.fn(),
        getScanStatus: jest.fn(
            () =>
                new Promise<LibraryScanSnapshot>(resolve => {
                    resolveSnapshot = resolve
                }),
        ),
        validateFolders: jest.fn(),
        patchSettings: jest.fn(),
    }

    const setup = () => {
        TestBed.configureTestingModule({
            providers: [{ provide: ElectronService, useValue: { isElectron: true, api } }],
        })
        return TestBed.inject(LibraryService)
    }

    beforeEach(() => {
        scanEvents = new Subject<LibraryScanStatusEvent>()
        api.startScan.mockReset()
        api.getScanStatus.mockClear()
        api.validateFolders.mockReset()
        api.patchSettings.mockReset()
    })

    it('applies a snapshot that arrives before any push event', async () => {
        const service = setup()

        resolveSnapshot({
            status: status(1, 5),
            albums: [album('/covers/a'), album('/covers/b')],
            lastScan: null,
        })
        await service.synced

        expect(service.scanStatus()?.revision).toBe(5)
        expect(service.mosaicAlbums().map(a => a.coverUrl)).toEqual(['/covers/a', '/covers/b'])
    })

    it('applies a push event that arrives before the snapshot resolves', () => {
        const service = setup()

        pushEvent({ status: status(1, 3), newAlbums: [album('/covers/a')] })

        expect(service.scanStatus()?.revision).toBe(3)
        expect(service.mosaicAlbums()).toHaveLength(1)
    })

    it('rejects a stale snapshot that resolves after a newer event, but keeps its lastScan', async () => {
        const service = setup()

        pushEvent({ status: status(1, 7), newAlbums: [album('/covers/a')] })
        resolveSnapshot({
            status: status(1, 2),
            albums: [],
            lastScan: { count: 1, total: 1, finishedAt: 500, scannedFolders: ['/music'] },
        })
        await service.synced

        // Status/mosaic kept from the newer event…
        expect(service.scanStatus()?.revision).toBe(7)
        expect(service.mosaicAlbums()).toHaveLength(1)
        // …while the (status-independent) persisted aggregate still applied.
        expect(service.lastScan()?.finishedAt).toBe(500)
    })

    it('applies a newer snapshot even though an older push event was received first', async () => {
        const service = setup()

        pushEvent({ status: status(1, 2), newAlbums: [album('/covers/a')] })
        resolveSnapshot({
            status: status(1, 9, { readDone: 9 }),
            albums: [album('/covers/a'), album('/covers/b')],
            lastScan: null,
        })
        await service.synced

        expect(service.scanStatus()?.readDone).toBe(9)
        expect(service.mosaicAlbums().map(a => a.coverUrl)).toEqual(['/covers/a', '/covers/b'])
    })

    it('rejects push events from an older scan', () => {
        const service = setup()

        pushEvent({ status: status(2, 1), newAlbums: [] })
        pushEvent({ status: status(1, 99), newAlbums: [album('/covers/stale')] })

        expect(service.scanStatus()?.scanId).toBe(2)
        expect(service.mosaicAlbums()).toHaveLength(0)
    })

    it('shows the new scan when startScan resolves ahead of the first broadcast', async () => {
        const service = setup()
        resolveSnapshot({ status: status(1, 8), albums: [album('/covers/old')], lastScan: null })
        await service.synced
        const started = status(2, 1, { trigger: 'manual' })
        api.startScan.mockResolvedValue(started)

        await service.startScan('manual')

        expect(service.scanStatus()).toBe(started)
        expect(service.mosaicAlbums()).toEqual([])
        expect(service.mosaicAlbumCount()).toBe(0)
    })

    it('keeps progress and covers pushed before the start reply arrives', async () => {
        const service = setup()
        api.startScan.mockResolvedValue(status(2, 1))
        const starting = service.startScan('manual')
        const progress = status(2, 3)
        pushEvent({ status: progress, newAlbums: [album('/covers/a')] })
        await starting

        expect(service.scanStatus()).toBe(progress)
        expect(service.mosaicAlbums()).toEqual([album('/covers/a')])
    })

    it('releases the scan listener when Angular destroys the service', () => {
        setup()
        expect(scanEvents.observed).toBe(true)

        TestBed.resetTestingModule()

        expect(scanEvents.observed).toBe(false)
    })

    it('merges unseen covers from a late event for the current scan without rewinding status', async () => {
        const service = setup()
        const latest = status(1, 5)
        resolveSnapshot({ status: latest, albums: [album('/covers/a')], lastScan: null })
        await service.synced

        pushEvent({ status: status(1, 3), newAlbums: [album('/covers/a'), album('/covers/b')] })

        expect(service.scanStatus()).toBe(latest)
        expect(service.mosaicAlbums()).toEqual([album('/covers/a'), album('/covers/b')])
        expect(service.mosaicAlbumCount()).toBe(2)
    })

    it('moving to a new scan resets the mosaic exactly once and re-dedupes covers', () => {
        const service = setup()

        pushEvent({ status: status(1, 1), newAlbums: [album('/covers/a')] })
        pushEvent({ status: status(2, 1), newAlbums: [album('/covers/a')] })

        // Reset on the scan transition, then the same cover may reappear once.
        expect(service.scanStatus()?.scanId).toBe(2)
        expect(service.mosaicAlbums().map(a => a.coverUrl)).toEqual(['/covers/a'])

        // Replayed deltas within the same scan stay deduped.
        pushEvent({ status: status(2, 2), newAlbums: [album('/covers/a'), album('/covers/b')] })
        expect(service.mosaicAlbums().map(a => a.coverUrl)).toEqual(['/covers/a', '/covers/b'])
    })

    it('ignores a re-delivered status whose revision it already has', () => {
        const service = setup()

        pushEvent({ status: status(1, 4, { readDone: 4 }), newAlbums: [] })
        const applied = service.scanStatus()
        pushEvent({ status: status(1, 4, { readDone: 4 }), newAlbums: [] })

        // Every mutation bumps `revision`, so an equal one carries no news. Writing
        // it anyway would wake every reader — and an effect that pulls a snapshot on
        // change would then loop on its own writes.
        expect(service.scanStatus()).toBe(applied)
    })

    it('retains only the recent tail of album previews, but counts every arrival', () => {
        const service = setup()
        const arrivals = Array.from({ length: 250 }, (_, index) => album(`/covers/${index}`))

        pushEvent({ status: status(1, 1), newAlbums: arrivals })

        expect(service.mosaicAlbums()).toHaveLength(200)
        expect(service.mosaicAlbums().at(0)?.coverUrl).toBe('/covers/50')
        expect(service.mosaicAlbums().at(-1)?.coverUrl).toBe('/covers/249')
        expect(service.mosaicAlbumCount()).toBe(250)
    })

    it('canonicalizes and deduplicates every folder source before persisting', async () => {
        api.validateFolders.mockResolvedValue([
            { path: '/link', canonicalPath: '/music', available: true },
            { path: '/music', canonicalPath: '/music', available: true },
            { path: '/offline', canonicalPath: '/offline', available: false, error: 'Folder not found' },
        ])
        api.patchSettings.mockResolvedValue({ library: { folders: ['/music', '/offline'] } })
        const service = setup()
        resolveSnapshot({ status: null, albums: [], lastScan: null })
        await service.synced

        await service.saveFolders(['/link', '/music', '/offline'])

        expect(api.patchSettings).toHaveBeenCalledWith({
            library: { folders: ['/music', '/offline'] },
        })
    })

    it('keeps the library accessible when the last folder is removed', async () => {
        api.validateFolders.mockResolvedValue([])
        api.patchSettings.mockResolvedValue({ library: { folders: [], onboardingSkipped: true } })
        const service = setup()
        resolveSnapshot({ status: null, albums: [], lastScan: null })
        await service.synced

        await service.saveFolders([])

        expect(api.patchSettings).toHaveBeenCalledWith({
            library: { folders: [], onboardingSkipped: true },
        })
    })
})
