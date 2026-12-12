/** One identity for links from email, release pages, and track lists. */
export const normalizeBandcampReleaseUrl = (href: string, base?: string): string | null => {
    const url = URL.parse(href, base)
    if (!url || !['http:', 'https:'].includes(url.protocol)) return null
    url.protocol = 'https:'
    url.search = ''
    url.hash = ''
    return url.href.replace(/\/$/, '')
}

/** Artist custom domains can redirect to a different host and slug on Bandcamp. */
export const isBandcampArtistUrl = (url: string): boolean => new URL(url).hostname.endsWith('.bandcamp.com')
