import { Directive, ElementRef, inject } from '@angular/core'
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop'
import { EMPTY, distinctUntilChanged, filter, fromEvent, map, merge, of, switchMap, take } from 'rxjs'
import { LibraryService } from '../../core/services/library.service'

/** A repaired cache file keeps its URL. Retry failed images that are already on screen. */
@Directive({ selector: 'img[appRetryCoverAfterScan]' })
export class RetryCoverAfterScanDirective {
    constructor() {
        const image = inject<ElementRef<HTMLImageElement>>(ElementRef).nativeElement
        toObservable(inject(LibraryService).scanStatus)
            .pipe(
                filter(
                    status =>
                        status?.phase == 'completed' ||
                        status?.phase == 'failed' ||
                        status?.phase == 'cancelled',
                ),
                distinctUntilChanged((previous, current) => previous?.scanId == current?.scanId),
                switchMap(() => {
                    const source = image.getAttribute('src')
                    if (!source) return EMPTY
                    if (image.complete) return image.naturalWidth == 0 ? of(source) : EMPTY

                    // The request may still be reading the old, missing file. Wait for
                    // this load only. A second failure must not trigger a retry loop.
                    return merge(fromEvent(image, 'load'), fromEvent(image, 'error')).pipe(
                        take(1),
                        filter(event => event.type == 'error' && image.getAttribute('src') == source),
                        map(() => source),
                    )
                }),
                takeUntilDestroyed(),
            )
            // This subscription performs a DOM effect; it does not copy stream values into state.
            .subscribe(source => {
                image.src = source
            })
    }
}
