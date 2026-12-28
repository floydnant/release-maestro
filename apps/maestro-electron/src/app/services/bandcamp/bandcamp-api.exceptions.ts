import {
    Exception,
    USE_SAME_MESSAGE,
    FetchFailedException,
    diagnosticErrorSummary,
} from '@release-maestro/core'

export class BandcampApiException extends Exception {}

export class BandcampApiRedirectException extends BandcampApiException {
    constructor(
        public url: string,
        message: string,
    ) {
        super(message, 'This page could not be opened because of a redirect problem.')
    }
}

export class BandcampApiRateLimitedException extends BandcampApiException {
    constructor(
        public url: string,
        public retryAt: Date,
        public readonly source: 'gate' | 'response' = 'gate',
    ) {
        super('Bandcamp is limiting requests. Please try again later.', USE_SAME_MESSAGE)
    }
}

export class BandcampApiFailedToFetchTralbumException extends BandcampApiException {
    /**
     * Bandcamp refused the page: it is gone, forbidden or unavailable here, so asking again will not
     * help. A timeout is not a refusal, and neither is a rate limit.
     */
    readonly isPermanent: boolean

    constructor(
        public url: string,
        public status: number,
    ) {
        super(
            `Failed to fetch tralbum info from ${url} (status: ${status})`,
            status == 404
                ? 'The Bandcamp track or album could not be found'
                : 'An error occurred while fetching the Bandcamp track or album',
        )
        this.isPermanent = status >= 400 && status < 500 && status !== 408 && status !== 429
    }
}

export class BandcampApiMalformedTralbumDataException extends BandcampApiException {
    constructor(
        public url: string,
        public originalEror?: Error,
    ) {
        super(
            `Failed to parse tralbum data from ${url}`,
            "We weren't able to retrieve the album or track data from Bandcamp. This is likely due to a change in the Bandcamp website structure.",
        )
    }
}

/** Preserve the status or transport failure without copying the URL or server message. */
export function lookupFailure(error: unknown) {
    if (error instanceof BandcampApiFailedToFetchTralbumException) return { httpStatus: error.status }
    if (error instanceof FetchFailedException) return diagnosticErrorSummary(error.originalError)
    return diagnosticErrorSummary(error)
}
