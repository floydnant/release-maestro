import { CheerioAPI, load as cheerioLoad } from 'cheerio'
import {
    AttributeTralbumData,
    BandData,
    ScrapedTralbumInfo,
    tralbumDataAttrSchema,
    normalizeBandcampReleaseUrl,
    isBandcampArtistUrl,
} from '@release-maestro/core'
import { BandcampApiMalformedTralbumDataException } from './bandcamp-api.exceptions'
import { BandcampHttpClient, BandcampRequestPurpose } from './bandcamp-http.client'

const parseTralbumData = ($: CheerioAPI): AttributeTralbumData => {
    const tralbumJson = $('[data-tralbum]').attr('data-tralbum')
    if (!tralbumJson) throw new Error('No tralbum data found')

    const parsed = JSON.parse(tralbumJson)
    return tralbumDataAttrSchema.parse(parsed)
}

/**
 * The whole bio's markup. Bandcamp hides the end of a long bio in `.peekaboo-text`, behind a "more"
 * control of its own; the feed shortens the bio to fit its own layout instead.
 */
const parseBandBio = ($: CheerioAPI): string | null => {
    const bio = $('#bio-container #bio-text').first().clone()
    bio.find('.peekaboo-link, .lightweightBreak').remove()
    bio.find('.peekaboo-text').each((_, hidden) => {
        $(hidden).replaceWith($(hidden).html() ?? '')
    })
    // Collapsing whitespace only drops the markup's indentation: Bandcamp breaks lines with `<br>`.
    return (
        bio
            .html()
            ?.replace(/[ \t\n\r\f]+/g, ' ')
            .trim() || null
    )
}

const parseBandData = ($: CheerioAPI): BandData | null => {
    const bandImageUrl = $('#bio-container img').attr('src')
    const bandName = $('#bio-container #band-name-location .title').text()
    const bandLocation = $('#bio-container #band-name-location .location').text()
    // @TODO: the recommended link could prove useful for crawling the network of labels/artists in the future
    const bandLinks = $('#bio-container #band-links a, #bio-container #recommended a')
        .map((_, link) => {
            const cheerioLink = $(link)
            return {
                url: cheerioLink.attr('href') || '',
                text: cheerioLink.text().trim(),
            }
        })
        .get()

    return {
        name: bandName,
        imageUrl: bandImageUrl || null,
        location: bandLocation || null,
        bio: parseBandBio($),
        links: bandLinks,
    }
}

/** Only a final Bandcamp release page can supply the identity of a custom-domain link. */
export const redirectedBandcampUrl = (requested: string, final: string): string | undefined => {
    if (isBandcampArtistUrl(requested) || !isBandcampArtistUrl(final)) return undefined
    if (!/^\/(album|track)\/[^/]+\/?$/.test(new URL(final).pathname)) return undefined
    return normalizeBandcampReleaseUrl(final) ?? undefined
}

export class BandcampApiBackendService {
    constructor(private readonly http: BandcampHttpClient) {}

    /** Covers a complete feed load, including database reads and parsing between HTTP requests. */
    holdFeedPriority(): () => void {
        return this.http.holdFeedPriority()
    }

    async scrapeTralbumInfo(
        url: string,
        signal?: AbortSignal,
        purpose: Exclude<BandcampRequestPurpose, 'preview'> = 'feed',
    ): Promise<ScrapedTralbumInfo> {
        const result = await this.http.get(url, { signal, purpose })
        const $ = cheerioLoad(result.html)

        const artworkUrl = $('#tralbumArt img').attr('src') || null
        let tralbumData: AttributeTralbumData | null = null
        try {
            tralbumData = parseTralbumData($)
        } catch (err) {
            this.http.discardPage(result)
            if (err instanceof Error) {
                throw new BandcampApiMalformedTralbumDataException(result.url || url, err)
            }
            throw err
        }
        // Resolve links before extracting the release copy or the band bio. Electron must receive Bandcamp URLs.
        $('#trackInfoInner > div.tralbumData a[href], #bio-container #bio-text a[href]')
            .toArray()
            .forEach(link => {
                const cheerioLink = $(link)
                const href = cheerioLink.attr('href')
                const resolved = href ? URL.parse(href, result.url || url) : null
                if (resolved) cheerioLink.attr('href', resolved.href)
                cheerioLink.attr('target', '_blank')
                cheerioLink.attr('rel', 'noopener noreferrer')
                // `noreferrer` already withholds the referrer. The renderer's sanitizer would drop this with a warning.
                cheerioLink.removeAttr('referrerpolicy')
            })
        const bandData = parseBandData($)

        const about = $('#trackInfoInner > div.tralbumData.tralbum-about').html() || ''
        const aboutLinks = $('#trackInfoInner > div.tralbumData.tralbum-about a')
            .toArray()
            .map(link => ({ url: $(link).attr('href') || '', text: $(link).text().trim() }))
        const credits = $('#trackInfoInner > div.tralbumData.tralbum-credits').html() || ''
        const creditsLinks = $('#trackInfoInner > div.tralbumData.tralbum-credits a')
            .toArray()
            .map(link => ({ url: $(link).attr('href') || '', text: $(link).text().trim() }))

        // @TODO: we could scrape the collectors info too (people supporting the release)

        // Redirects can change the serving host. Keep release identities on the original Bandcamp
        // host, so relative and same-site absolute links still match the notification's URLs.
        const pageUrl = new URL(result.url || url)
        const requestedUrl = new URL(url)
        const requestedOnBandcamp = isBandcampArtistUrl(url)
        const identityOrigin = requestedOnBandcamp ? requestedUrl.origin : pageUrl.origin
        const bandcampUrl = redirectedBandcampUrl(url, pageUrl.href)
        const releaseLink = (href: string): string | null => {
            const resolved = URL.parse(href, pageUrl)
            if (!resolved) return null
            if (resolved.origin === pageUrl.origin)
                return normalizeBandcampReleaseUrl(identityOrigin + resolved.pathname)
            return normalizeBandcampReleaseUrl(resolved.href)
        }
        const parentUrl =
            tralbumData.current.type === 'track' && tralbumData.album_url
                ? URL.parse(tralbumData.album_url, result.url || url)
                : null
        const parentAlbumUrl =
            parentUrl && /^\/album\/[^/]+\/?$/.test(parentUrl.pathname) ? releaseLink(parentUrl.href) : null

        return {
            artworkUrl,
            title: tralbumData?.current.title || null,
            artist: tralbumData?.current.artist || null,
            releaseDate: tralbumData?.album_release_date || tralbumData?.current.release_date || null,
            type: tralbumData?.current.type || 'album',
            parentAlbumUrl,
            ...(bandcampUrl && { bandcampUrl }),
            id: tralbumData?.current.id || null,
            about: about + credits,
            aboutLinks: [...aboutLinks, ...creditsLinks],
            band: bandData
                ? {
                      name: bandData.name,
                      imageUrl: bandData.imageUrl,
                      location: bandData.location,
                      bio: bandData.bio,
                      links: bandData.links,
                  }
                : null,
            tracks:
                tralbumData?.trackinfo.map(track => ({
                    title: track.title,
                    id: track.id || null,
                    artist: track.artist || null,
                    duration: track.duration,
                    titleLink: track.title_link ? releaseLink(track.title_link) : null,
                    albumPreorder: track.album_preorder,
                    streamUrl: track.file ? track.file['mp3-128'] || null : null,
                })) || [],
        }
    }
}
