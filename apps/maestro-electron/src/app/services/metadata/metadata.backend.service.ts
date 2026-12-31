import { ApplicationError } from '@release-maestro/core'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Observable } from 'rxjs'
import {
    MetadataEvent,
    MetadataPrescanUpdate,
    MetadataProtocolError,
    MetadataResponse,
    MetadataScanUpdate,
    PingResult,
    PrescanBatchData,
    PrescanResult,
    ScanItemData,
    ScanItemErrorData,
    ScanProgressData,
    ScanResult,
    ScanStartedData,
    SongMetadata,
    SongMetadataUpdate,
} from '@release-maestro/core'
import { createMainLogger, scanContext } from '../../logging/logger'
import { SidecarProcessService } from './sidecar-process.service'

const log = createMainLogger('metadata')

/** Thrown when the worker returns a structured (`ok: false`) error response. */
export class MetadataEngineException extends Error {
    constructor(
        public readonly code: MetadataProtocolError['code'],
        message: string,
        public readonly details?: unknown,
    ) {
        super(message)
        this.name = 'MetadataEngineException'
    }
}

const unwrap = <TResult>(response: MetadataResponse<TResult>): TResult => {
    if (response.ok) return response.result as TResult
    const error = response.error ?? { code: 'INTERNAL_ERROR' as const, message: 'Unknown engine error' }
    throw new MetadataEngineException(error.code, error.message, error.details)
}

const translateScanEvent = (event: MetadataEvent): MetadataScanUpdate => {
    switch (event.event) {
        case 'started':
            return { phase: 'started', total: (event.data as ScanStartedData).total }
        case 'progress': {
            const { done, total } = event.data as ScanProgressData
            return { phase: 'progress', done, total }
        }
        case 'item':
            return { phase: 'item', metadata: (event.data as ScanItemData).metadata }
        case 'item_error': {
            const { path, code, error } = event.data as ScanItemErrorData
            return { phase: 'itemError', path, code, error }
        }
        case 'batch':
            throw new Error('Unexpected batch event during metadata read')
    }
}

/**
 * Typed, app-facing API over the {@link SidecarProcessService}. Injects the cover-art
 * cache directory into every request and translates raw worker events into the
 * renderer-facing {@link MetadataScanUpdate} stream.
 */
export class MetadataBackendService {
    constructor(
        private readonly sidecar: SidecarProcessService,
        private readonly coverArtCacheDir: string,
    ) {}

    async ping(): Promise<PingResult> {
        const result = unwrap(await this.sidecar.send<PingResult>('ping', {}))
        if (typeof result.extractorVersion !== 'string' || !/^[0-9a-f]{16}$/.test(result.extractorVersion)) {
            throw new ApplicationError(
                'INVALID_EXTRACTOR_VERSION',
                'metadata-engine returned an invalid extractor version',
            )
        }
        return result
    }

    async readFile(path: string): Promise<SongMetadata | null> {
        const response = await this.sidecar.send<SongMetadata | null>('read_file', {
            path,
            coverArtCacheDir: this.coverArtCacheDir,
        })
        return unwrap(response)
    }

    async writeTags(path: string, update: SongMetadataUpdate): Promise<SongMetadata> {
        const response = await this.sidecar.send<SongMetadata>('write_tags', {
            path,
            update,
            coverArtCacheDir: this.coverArtCacheDir,
        })
        return unwrap(response)
    }

    private cancel(requestId: string): void {
        // The worker can exit before it acknowledges cancellation. The scan reports its own outcome.
        void this.sidecar.send('cancel', { requestId }).catch(error => {
            log.error('metadata.cancel.failed', error, { requestId, scanId: scanContext.getStore() ?? null })
        })
    }

    prescan(paths: string[], abortSignal?: AbortSignal, batchSize = 200): Observable<MetadataPrescanUpdate> {
        return new Observable<MetadataPrescanUpdate>(subscriber => {
            const { id, done } = this.sidecar.startRequest<PrescanResult>(
                'prescan',
                { paths, batchSize },
                event => {
                    switch (event.event) {
                        case 'started':
                            subscriber.next({ phase: 'started' })
                            break
                        case 'batch':
                            subscriber.next({
                                phase: 'batch',
                                items: (event.data as PrescanBatchData).items,
                            })
                            break
                        case 'item_error': {
                            const { path, code, error } = event.data as ScanItemErrorData
                            subscriber.next({ phase: 'itemError', path, code, error })
                            break
                        }
                    }
                },
            )

            const onAbort = AsyncLocalStorage.bind(() => this.cancel(id))
            abortSignal?.addEventListener('abort', onAbort, { once: true })

            done.then(
                response => {
                    if (response.ok) {
                        subscriber.next({
                            phase: 'completed',
                            count: (response.result as PrescanResult).count,
                            errors: (response.result as PrescanResult).errors,
                        })
                    } else {
                        subscriber.next({
                            phase: 'error',
                            error: response.error ?? {
                                code: 'INTERNAL_ERROR',
                                message: 'Unknown engine error',
                            },
                        })
                    }
                    subscriber.complete()
                },
                error => subscriber.error(error),
            )

            return () => abortSignal?.removeEventListener('abort', onAbort)
        })
    }

    readFiles(paths: string[], abortSignal?: AbortSignal): Observable<MetadataScanUpdate> {
        return new Observable<MetadataScanUpdate>(subscriber => {
            const { id, done } = this.sidecar.startRequest<ScanResult>(
                'read_files',
                { paths, coverArtCacheDir: this.coverArtCacheDir },
                event => subscriber.next(translateScanEvent(event)),
            )

            const onAbort = AsyncLocalStorage.bind(() => this.cancel(id))
            abortSignal?.addEventListener('abort', onAbort, { once: true })

            done.then(
                response => {
                    if (response.ok) {
                        const { count, total } = response.result as ScanResult
                        subscriber.next({ phase: 'completed', count, total })
                    } else {
                        subscriber.next({
                            phase: 'error',
                            error: response.error ?? {
                                code: 'INTERNAL_ERROR',
                                message: 'Unknown engine error',
                            },
                        })
                    }
                    subscriber.complete()
                },
                error => subscriber.error(error),
            )

            return () => abortSignal?.removeEventListener('abort', onAbort)
        })
    }

    /**
     * Scans the given paths, streaming per-file results and progress. Aborting the
     * signal sends a cooperative `cancel` to the worker for this scan.
     */
    scan(paths: string[], abortSignal?: AbortSignal): Observable<MetadataScanUpdate> {
        return new Observable<MetadataScanUpdate>(subscriber => {
            const { id, done } = this.sidecar.startRequest<ScanResult>(
                'scan',
                { paths, coverArtCacheDir: this.coverArtCacheDir },
                event => subscriber.next(translateScanEvent(event)),
            )

            const onAbort = AsyncLocalStorage.bind(() => this.cancel(id))
            abortSignal?.addEventListener('abort', onAbort, { once: true })

            done.then(
                response => {
                    if (response.ok) {
                        const { count, total } = response.result as ScanResult
                        subscriber.next({ phase: 'completed', count, total })
                    } else {
                        subscriber.next({
                            phase: 'error',
                            error: response.error ?? {
                                code: 'INTERNAL_ERROR',
                                message: 'Unknown engine error',
                            },
                        })
                    }
                    subscriber.complete()
                },
                error => subscriber.error(error),
            )

            return () => abortSignal?.removeEventListener('abort', onAbort)
        })
    }
}
