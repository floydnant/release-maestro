import { ElementRef, signal } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { LibraryService } from '../../core/services/library.service'
import { RetryCoverAfterScanDirective } from './retry-cover-after-scan.directive'

describe('RetryCoverAfterScanDirective', () => {
    const mount = (complete: boolean) => {
        const image = document.createElement('img')
        image.src = '/cache/front.png'
        jest.spyOn(image, 'complete', 'get').mockReturnValue(complete)
        const reload = jest.spyOn(image, 'src', 'set')
        const scanStatus = signal({ scanId: 1, phase: 'reading' })
        TestBed.configureTestingModule({
            providers: [
                { provide: ElementRef, useValue: new ElementRef(image) },
                { provide: LibraryService, useValue: { scanStatus } },
            ],
        })
        TestBed.runInInjectionContext(() => new RetryCoverAfterScanDirective())
        TestBed.tick()
        const finish = (scanId: number) => {
            scanStatus.set({ scanId, phase: 'completed' })
            TestBed.tick()
        }
        return { image, reload, finish }
    }

    it('retries a broken image at the same URL only once per scan', () => {
        const { image, reload, finish } = mount(true)
        expect(reload).not.toHaveBeenCalled()
        finish(1)
        finish(1)
        image.dispatchEvent(new Event('error'))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledWith('/cache/front.png')
        finish(2)
        expect(reload).toHaveBeenCalledTimes(2)
    })

    it('retries a load that fails just after scan completion, without a retry loop', () => {
        const { image, reload, finish } = mount(false)
        finish(1)
        expect(reload).not.toHaveBeenCalled()
        image.dispatchEvent(new Event('error'))
        image.dispatchEvent(new Event('error'))
        expect(reload).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledWith('/cache/front.png')
    })

    it('leaves a replaced image alone while the old load settles', () => {
        const { image, reload, finish } = mount(false)
        finish(1)
        image.setAttribute('src', '/cache/other.png')
        image.dispatchEvent(new Event('error'))
        expect(reload).not.toHaveBeenCalled()
    })
})
