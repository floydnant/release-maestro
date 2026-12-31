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

/** Local measurements of real requests. Query strings, cookie values and email content are excluded. */
export class BandcampRequestJournal {
    private readonly seconds = new Map<number, number>()

    /** Only an opt-in console trace needs details about the current request. */
    start(
        { url, purpose, queuedAt, chainId, hop }: BandcampRequestDetails,
        gate: BandcampRequestGate['state'],
    ): RequestEntry | null {
        const startedAt = Date.now()
        const second = Math.floor(startedAt / 1000)
        this.seconds.set(second, (this.seconds.get(second) ?? 0) + 1)
        for (const timestamp of this.seconds.keys()) {
            if (timestamp <= second - WINDOW_SECONDS) this.seconds.delete(timestamp)
        }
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
        let startsLastMinute = 0
        let startsLastFiveMinutes = 0
        for (const [timestamp, count] of this.seconds) {
            if (timestamp > second - 60) startsLastMinute += count
            if (timestamp > second - WINDOW_SECONDS) startsLastFiveMinutes += count
        }
        return {
            backgroundIntervalMs: gate.backgroundIntervalMs,
            backgroundLimit: gate.backgroundLimit,
            windowLimit: gate.windowLimit,
            windowStarts: gate.windowStarts,
            startsLastMinute,
            startsLastFiveMinutes,
        }
    }
}
