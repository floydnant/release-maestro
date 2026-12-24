import undici, { getGlobalDispatcher, Headers, Response } from 'undici'
import { load } from 'cheerio'
import { createServer } from 'node:http'
import tls from 'node:tls'
import { BandcampApiBackendService } from './bandcamp-api.backend.service'
import {
    BandcampApiMalformedTralbumDataException,
    BandcampApiRateLimitedException,
} from './bandcamp-api.exceptions'
import { BandcampHttpClient, BandcampRequestPurpose } from './bandcamp-http.client'
import { WebScrapingService } from '../web-scraping/web-scraping.service'

const releaseData = {
    current: { title: 'Night Signals', artist: 'Test Artist', type: 'album', id: 42 },
    album_release_date: '03 Nov 2026 00:00:00 GMT',
    trackinfo: [
        {
            title: 'First Light',
            duration: 180,
            id: 43,
            title_link: '/track/first-light',
            album_preorder: false,
            file: { 'mp3-128': 'https://audio.example/first-light.mp3' },
        },
    ],
}

const releaseHtml = `
    <script data-tralbum="${JSON.stringify(releaseData).replaceAll('"', '&quot;')}"></script>
    <div id="tralbumArt"><img src="https://images.example/cover.jpg"></div>
    <div id="bio-container">
        <img src="https://images.example/artist.jpg">
        <div id="band-name-location"><span class="title">Test Artist</span><span class="location">Berlin</span></div>
        <div id="bio-text">Artist biography</div>
        <div id="band-links"><a href="https://artist.example">Website</a></div>
    </div>
    <div id="trackInfoInner">
        <div class="tralbumData tralbum-about">About <a href="https://label.example">the label</a></div>
    </div>
`

describe('BandcampApiBackendService HTTP hydration', () => {
    const service = new BandcampApiBackendService(new BandcampHttpClient())
    const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'text/html')
        if (request.url === '/album/night-signals') {
            response.end(releaseHtml)
        } else if (request.url === '/album/malformed') {
            response.end('<script data-tralbum="{}"></script>')
        } else {
            response.writeHead(429).end('Too Many Requests')
        }
    })
    let origin: string

    beforeAll(async () => {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('Expected an HTTP server address')
        origin = `http://127.0.0.1:${address.port}`
    })

    afterAll(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close(error => (error ? reject(error) : resolve()))
        })
    })

    it('hydrates release metadata and playable tracks through fetch without a browser', async () => {
        const release = await service.scrapeTralbumInfo(`${origin}/album/night-signals`)

        expect(release).toMatchObject({
            title: 'Night Signals',
            artist: 'Test Artist',
            releaseDate: '2026-11-03',
            type: 'album',
            id: 42,
            artworkUrl: 'https://images.example/cover.jpg',
            band: {
                name: 'Test Artist',
                location: 'Berlin',
                bio: 'Artist biography',
                links: [{ url: 'https://artist.example', text: 'Website' }],
            },
            tracks: [
                {
                    title: 'First Light',
                    duration: 180,
                    streamUrl: 'https://audio.example/first-light.mp3',
                },
            ],
        })
        expect(release.about).toContain('target="_blank" rel="noopener noreferrer"')
        expect(release.aboutLinks).toEqual([{ url: 'https://label.example/', text: 'the label' }])
    })

    it('hydrates pages without using the HTTP client bundled in Electron', async () => {
        const bundledFetch = jest
            .spyOn(globalThis, 'fetch')
            .mockRejectedValue(new Error('Bundled HTTP client is unavailable'))
        const sharedDispatch = jest.spyOn(getGlobalDispatcher(), 'dispatch').mockImplementation(() => {
            throw new Error('Shared HTTP dispatcher is unavailable')
        })
        try {
            const release = await new BandcampApiBackendService(new BandcampHttpClient()).scrapeTralbumInfo(
                `${origin}/album/night-signals`,
            )
            expect(release.title).toBe('Night Signals')
            expect(bundledFetch).not.toHaveBeenCalled()
            expect(sharedDispatch).not.toHaveBeenCalled()
        } finally {
            bundledFetch.mockRestore()
            sharedDispatch.mockRestore()
        }
    })

    it('offers only HTTP/1.1 when connecting over TLS', async () => {
        const client = new BandcampHttpClient()
        const connect = jest.spyOn(tls, 'connect').mockImplementation(() => {
            throw new Error('Stop before opening the TLS socket')
        })
        const url = new URL('/album/protocol-check', origin)
        url.protocol = 'https:'

        try {
            await expect(client.get(url.href)).rejects.toThrow('Failed to fetch page')
            expect(connect).toHaveBeenCalledWith(expect.objectContaining({ ALPNProtocols: ['http/1.1'] }))
        } finally {
            connect.mockRestore()
        }
    })

    it('reports malformed Bandcamp data as a hydration error', async () => {
        await expect(service.scrapeTralbumInfo(`${origin}/album/malformed`)).rejects.toBeInstanceOf(
            BandcampApiMalformedTralbumDataException,
        )
    })

    it('reports rate limits without attempting browser cookie retrieval', async () => {
        await expect(service.scrapeTralbumInfo(`${origin}/album/rate-limited`)).rejects.toBeInstanceOf(
            BandcampApiRateLimitedException,
        )
    })
})

describe('BandcampApiBackendService release links', () => {
    const releaseUrl = 'https://label.bandcamp.com/track/elemento'

    beforeEach(() => {
        const tralbum = {
            album_url: '/album/occultation',
            current: { title: 'Elemento', type: 'track', id: 123 },
            trackinfo: [],
        }
        jest.spyOn(undici, 'fetch').mockResolvedValue(
            new Response(`
                <div data-tralbum='${JSON.stringify(tralbum)}'></div>
                <div id="trackInfoInner">
                    <div class="tralbumData tralbum-about">
                        <a href="https://artist.example.com">Artist website</a>
                    </div>
                    <div class="tralbumData tralbum-credits">
                        from <a href="/album/occultation"><em>OCCULTATION</em></a>,
                        <a href="../album/another-release">Another release</a>
                    </div>
                </div>
            `),
        )
    })

    afterEach(() => jest.restoreAllMocks())

    it.each<Exclude<BandcampRequestPurpose, 'preview'>>(['feed', 'import'])(
        'hydrates a release whose custom domain loops for unidentified %s requests',
        async purpose => {
            const url = 'https://malingenie.bandcamp.com/track/hedonic-setpoint-85'
            const customUrl = 'https://malingenie.net/track/hedonic-setpoint-85'
            const tralbum = {
                album_url: '/album/hedonic-setpoint-ix',
                current: { title: 'Hedonic Setpoint 85', type: 'track', id: 85 },
                trackinfo: [
                    {
                        title: 'Hedonic Setpoint 85',
                        duration: 300,
                        album_preorder: false,
                        file: { 'mp3-128': 'https://audio.example/85.mp3' },
                    },
                ],
            }
            // Bandcamp serves bots directly; other clients get a 301 to the custom domain,
            // which sends a 303 back to Bandcamp. Replaying that pair must still hydrate.
            const fetchMock = jest.spyOn(undici, 'fetch').mockImplementation(async (requestedUrl, init) => {
                if (requestedUrl === customUrl)
                    return new Response(null, { status: 303, headers: { Location: url } })
                if (!/bot/i.test(new Headers(init?.headers).get('User-Agent') ?? ''))
                    return new Response(null, { status: 301, headers: { Location: customUrl } })
                return new Response(`<div data-tralbum='${JSON.stringify(tralbum)}'></div>`)
            })
            const service = new BandcampApiBackendService(new BandcampHttpClient())

            await expect(service.scrapeTralbumInfo(url, undefined, purpose)).resolves.toMatchObject({
                title: 'Hedonic Setpoint 85',
                type: 'track',
                parentAlbumUrl: 'https://malingenie.bandcamp.com/album/hedonic-setpoint-ix',
                tracks: [{ streamUrl: 'https://audio.example/85.mp3' }],
            })
            expect(fetchMock).toHaveBeenCalledTimes(1)
        },
    )

    it('fetches a recovered release on Retry instead of reusing malformed cached HTML', async () => {
        const html = `<div data-tralbum='${JSON.stringify({
            current: { title: 'Recovered', type: 'album', id: 1 },
            trackinfo: [],
        })}'></div>`
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockResolvedValueOnce(new Response('<html>Please try again later</html>'))
            .mockResolvedValueOnce(new Response(html))
        const service = new BandcampApiBackendService(new BandcampHttpClient())

        await expect(service.scrapeTralbumInfo(releaseUrl)).rejects.toThrow('Failed to parse tralbum data')
        await expect(service.scrapeTralbumInfo(releaseUrl)).resolves.toMatchObject({ title: 'Recovered' })
        await expect(service.scrapeTralbumInfo(releaseUrl)).resolves.toMatchObject({ title: 'Recovered' })
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it.each(['/', '/album/', '/track/elemento', null, undefined])(
        'keeps a track without an album when album_url is %s',
        async albumUrl => {
            jest.spyOn(undici, 'fetch').mockResolvedValue(
                new Response(
                    `<div data-tralbum='${JSON.stringify({
                        album_url: albumUrl,
                        current: { title: 'Elemento', type: 'track', id: 123 },
                        trackinfo: [],
                    })}'></div>`,
                ),
            )

            const result = await new BandcampApiBackendService(new BandcampHttpClient()).scrapeTralbumInfo(
                releaseUrl,
            )
            expect(result.parentAlbumUrl).toBeNull()
            expect(result.type).toBe('track')
        },
    )

    it('opens the parent album from the track credits on Bandcamp', async () => {
        const result = await new BandcampApiBackendService(new BandcampHttpClient()).scrapeTralbumInfo(
            releaseUrl,
        )
        const $ = load(result.about)
        const parentAlbum = $('a').filter((_, link) => $(link).text() === 'OCCULTATION')

        expect(parentAlbum.attr('href')).toBe('https://label.bandcamp.com/album/occultation')
        expect(result.parentAlbumUrl).toBe('https://label.bandcamp.com/album/occultation')
        expect(parentAlbum.attr('target')).toBe('_blank')
        expect(parentAlbum.attr('rel')).toBe('noopener noreferrer')
        expect(parentAlbum.find('em').text()).toBe('OCCULTATION')
        expect(result.aboutLinks).toContainEqual({
            url: 'https://label.bandcamp.com/album/occultation',
            text: 'OCCULTATION',
        })
    })

    it('keeps absolute links and resolves other relative credits links against the release page', async () => {
        const result = await new BandcampApiBackendService(new BandcampHttpClient()).scrapeTralbumInfo(
            releaseUrl,
        )
        const $ = load(result.about)

        expect(
            $('a')
                .map((_, link) => $(link).attr('href'))
                .get(),
        ).toEqual([
            'https://artist.example.com/',
            'https://label.bandcamp.com/album/occultation',
            'https://label.bandcamp.com/album/another-release',
        ])
        for (const link of $('a').toArray()) {
            expect($(link).attr('target')).toBe('_blank')
            expect($(link).attr('rel')).toBe('noopener noreferrer')
        }
    })
})

describe('Bandcamp request pacing', () => {
    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    it('shares cooldowns between release lookups and Bandcamp link previews', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const html = `<div data-tralbum='${JSON.stringify({
            current: { title: 'Album', type: 'album', id: 1 },
            trackinfo: [],
        })}'></div>`
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
            .mockImplementation(async () => new Response(html))
        const http = new BandcampHttpClient()
        const service = new BandcampApiBackendService(http)
        const previews = new WebScrapingService(http)
        const first = service
            .scrapeTralbumInfo('https://one.bandcamp.com/album/first', undefined, 'import')
            .catch(error => error)
        const second = previews.getLinkMetaData('https://two.bandcamp.com/album/second')
        await jest.advanceTimersByTimeAsync(1999)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        await jest.advanceTimersByTimeAsync(30_001)
        await expect(first).resolves.toMatchObject({ title: 'Album' })
        await expect(second).resolves.toMatchObject({ url: 'https://two.bandcamp.com/album/second' })
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('keeps non-Bandcamp previews independent of a Bandcamp cooldown', async () => {
        jest.useFakeTimers({ doNotFake: ['queueMicrotask'] })
        const fetchMock = jest
            .spyOn(undici, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }))
            .mockImplementation(async () => new Response('<title>Website</title>'))
        const http = new BandcampHttpClient()
        await expect(http.get('https://bandcamp.com')).rejects.toThrow('Bandcamp is limiting requests')
        const previews = new WebScrapingService(http)
        await expect(previews.getLinkMetaData('https://artist.example.com')).resolves.toMatchObject({
            title: 'Website',
        })
        await expect(previews.getLinkMetaData('https://notbandcamp.com')).resolves.toMatchObject({
            title: 'Website',
        })
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })
})

describe('BandcampApiBackendService band bio', () => {
    const tralbum = { current: { title: 'Tidepool', type: 'album', id: 7 }, trackinfo: [] }
    const scrapeBio = async (bioMarkup: string, url: string) => {
        jest.spyOn(undici, 'fetch').mockResolvedValue(
            new Response(`
                <div data-tralbum='${JSON.stringify(tralbum)}'></div>
                <div id="bio-container">
                    <div id="band-name-location"><span class="title">Shore Lines</span></div>
                    <p id="bio-text">${bioMarkup}</p>
                </div>
            `),
        )
        const release = await new BandcampApiBackendService(new BandcampHttpClient()).scrapeTralbumInfo(url)
        return release.band?.bio
    }

    afterEach(() => jest.restoreAllMocks())

    it('keeps the whole bio that Bandcamp hides behind its own "more"', async () => {
        // Bandcamp's markup: the visible lead, the hidden rest, then the ellipsis and "more" control.
        const bio = await scrapeBio(
            `
                Shore Lines is a small label for tape loops, field recordings and slow
                <span class="peekaboo-text">ambient.<br><span class="lightweightBreak"></span><br>Since 2014, we have released patient music.</span>
                <span class="peekaboo-link"><span class="peekaboo-ellipsis">...</span>&nbsp;<a>more</a></span>
            `,
            'https://shorelines.bandcamp.com/album/tidepool-long-bio',
        )

        expect(bio).toBe(
            'Shore Lines is a small label for tape loops, field recordings and slow ambient.<br><br>' +
                'Since 2014, we have released patient music.',
        )
    })

    it('opens bio links outside the app at their full address', async () => {
        const bio = await scrapeBio(
            `Enquiries: <a href="/contact" rel="nofollow ugc" referrerpolicy="strict-origin-when-cross-origin">write to us</a>`,
            'https://shorelines.bandcamp.com/album/tidepool-bio-link',
        )

        expect(bio).toBe(
            'Enquiries: <a href="https://shorelines.bandcamp.com/contact" rel="noopener noreferrer" target="_blank">write to us</a>',
        )
    })
})
