import { TestBed } from '@angular/core/testing'
import type { DesktopApi, EmailImportProgressUpdate } from '@release-maestro/core'
import { fromPartial } from '@total-typescript/shoehorn'
import { ElectronService } from './electron.service'

describe('ElectronService', () => {
    afterEach(() => {
        delete window.maestro
    })

    it('works in a browser without a preload', () => {
        const service = TestBed.inject(ElectronService)
        expect(service.isElectron).toBe(false)
        expect(() => service.api).toThrow('Desktop API is unavailable')
    })

    it('shares each listener until the last unsubscribe and reconnects on demand', () => {
        const dispose = jest.fn()
        let emit!: (update: EmailImportProgressUpdate) => void
        const listen = jest.fn((listener: typeof emit) => {
            emit = listener
            return dispose
        })
        const scan = jest.fn()
        window.maestro = fromPartial<DesktopApi>({
            subscriptions: { onEmailImportProgress: listen, onScanStatus: scan },
        })
        const service = TestBed.inject(ElectronService)
        const progress = service.api.onEmailImportProgress()
        expect(listen).not.toHaveBeenCalled()

        const first = jest.fn()
        const second = jest.fn()
        const firstSubscription = progress.subscribe(first)
        const update: EmailImportProgressUpdate = { phase: 'started', trigger: 'manual' }
        emit(update)
        const secondSubscription = service.api.onEmailImportProgress().subscribe(second)
        expect(listen).toHaveBeenCalledTimes(1)
        expect(scan).not.toHaveBeenCalled()
        expect(second).not.toHaveBeenCalled()
        firstSubscription.unsubscribe()
        expect(dispose).not.toHaveBeenCalled()
        emit(update)
        expect(first).toHaveBeenCalledTimes(1)
        expect(second).toHaveBeenCalledWith(update)
        secondSubscription.unsubscribe()
        expect(dispose).toHaveBeenCalledTimes(1)

        const next = progress.subscribe()
        expect(listen).toHaveBeenCalledTimes(2)
        next.unsubscribe()
        expect(dispose).toHaveBeenCalledTimes(2)
    })
})
