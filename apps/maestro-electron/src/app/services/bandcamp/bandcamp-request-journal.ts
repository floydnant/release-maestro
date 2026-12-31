import type { Response } from 'undici'
import { BandcampRequestGate, BandcampRequestPurpose } from './bandcamp-request-gate'

const WINDOW_SECONDS = 300

export type BandcampRequestDetails = {
    url: string
    purpose: BandcampRequestPurpose
    queuedAt: number
    chainId: number
    hop: number
}

type RequestEntry = {
    chainId: number
    hop: number
    startedAt: number
    purpose: BandcampRequestPurpose
    url: string
    queueWaitMs: number
    status: number | null
    durationMs: number | null
    retryAfter: string | null
    redirectTo?: string
    cookies?: { name: string; domain: string | null }[]
    error?: string
    gate: BandcampRequestGate['state']
}

const publicUrl = (url: string): string => {
    const parsed = new URL(url)
    return parsed.origin + parsed.pathname
}

const emptyBucket = () => ({
    starts: 0,
    feedStarts: 0,
    importStarts: 0,
    previewStarts: 0,
    feed429: 0,
    import429: 0,
    preview429: 0,
})

/** Local measurements of real requests. Query strings, cookie values and email content are excluded. */
export class BandcampRequestJournal {
    private readonly seconds = new Map<number, ReturnType<typeof emptyBucket>>()
    private cacheHits = 0

    cacheHit() {
        this.cacheHits++
    }

    rateLimited(purpose: BandcampRequestPurpose) {
        this.bucket(Date.now())[`${purpose}429`]++
    }

    private bucket(time: number) {
        const second = Math.floor(time / 1000)
        let bucket = this.seconds.get(second)
        if (!bucket) {
            bucket = emptyBucket()
            this.seconds.set(second, bucket)
            for (const timestamp of this.seconds.keys()) {
                if (timestamp <= second - WINDOW_SECONDS || timestamp > second) this.seconds.delete(timestamp)
            }
        }
        return bucket
    }

    /** Only an opt-in console trace needs details about the current request. */
    start(
        { url, purpose, queuedAt, chainId, hop }: BandcampRequestDetails,
        gate: BandcampRequestGate['state'],
    ): RequestEntry | null {
        const startedAt = Date.now()
        const bucket = this.bucket(startedAt)
        bucket.starts++
        bucket[`${purpose}Starts`]++
        if (process.env.RELEASE_MAESTRO_BANDCAMP_DIAGNOSTICS !== '1') return null
        return {
            chainId,
            hop,
            startedAt,
            purpose,
            url: publicUrl(url),
            queueWaitMs: startedAt - queuedAt,
            status: null,
            durationMs: null,
            retryAfter: null,
            gate,
        }
    }

    response(entry: RequestEntry, response: Response): void {
        entry.status = response.status
        entry.retryAfter = response.headers.get('Retry-After')
        const location = response.headers.get('Location')
        const destination = location ? URL.parse(location, entry.url) : null
        if (destination && ['http:', 'https:'].includes(destination.protocol))
            entry.redirectTo = publicUrl(destination.href)
        const cookies = response.headers.getSetCookie().map(header => ({
            name: header.slice(0, header.indexOf('=')),
            domain: header.match(/;\s*domain=([^;]+)/i)?.[1] ?? null,
        }))
        if (cookies.length) entry.cookies = cookies
    }

    finish(entry: RequestEntry, error?: string): void {
        entry.durationMs = Date.now() - entry.startedAt
        if (error) entry.error = error
        console.info('[Bandcamp request]', JSON.stringify(entry))
    }

    traffic(gate: BandcampRequestGate['state']) {
        const second = Math.floor(Date.now() / 1000)
        const minute = emptyBucket()
        const five = emptyBucket()
        for (const [timestamp, bucket] of this.seconds) {
            if (timestamp > second || timestamp <= second - WINDOW_SECONDS) continue
            for (const key of Object.keys(bucket) as (keyof typeof bucket)[]) {
                if (timestamp > second - 60) minute[key] += bucket[key]
                five[key] += bucket[key]
            }
        }
        return {
            ...gate,
            cacheHits: this.cacheHits,
            startsLastMinute: minute.starts,
            startsLastFiveMinutes: five.starts,
            feedStartsLastMinute: minute.feedStarts,
            importStartsLastMinute: minute.importStarts,
            previewStartsLastMinute: minute.previewStarts,
            feedStartsLastFiveMinutes: five.feedStarts,
            importStartsLastFiveMinutes: five.importStarts,
            previewStartsLastFiveMinutes: five.previewStarts,
            feed429LastMinute: minute.feed429,
            import429LastMinute: minute.import429,
            preview429LastMinute: minute.preview429,
            feed429LastFiveMinutes: five.feed429,
            import429LastFiveMinutes: five.import429,
            preview429LastFiveMinutes: five.preview429,
        }
    }
}
