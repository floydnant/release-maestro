import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { extname, isAbsolute } from 'node:path'
import { rendererScheme } from './renderer-scheme'

export const coverArtOrigin = `${rendererScheme}://cover-art`
const secret = randomBytes(32)
const contentTypes = new Map([
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.png', 'image/png'],
    ['.gif', 'image/gif'],
    ['.bmp', 'image/bmp'],
    ['.tiff', 'image/tiff'],
    ['.tif', 'image/tiff'],
    ['.webp', 'image/webp'],
    ['.svg', 'image/svg+xml'],
])

const sign = (encodedPath: string) => createHmac('sha256', secret).update(encodedPath).digest()
export const coverArtContentType = (path: string) => contentTypes.get(extname(path).toLowerCase())

/** Issue per-launch URLs for artwork paths discovered by the library. Persist the path. */
export function coverArtUrl(path: string): string
export function coverArtUrl(path: string | null): string | null
export function coverArtUrl(path: string | null): string | null {
    if (path === null) return null
    const encoded = Buffer.from(path).toString('base64url')
    return `${coverArtOrigin}/${encoded}.${sign(encoded).toString('hex')}`
}

export function resolveCoverArtPath(pathname: string): string | null {
    const match = /^\/([\w-]+)\.([a-f0-9]{64})$/.exec(pathname)
    if (!match?.[1] || !match[2] || !timingSafeEqual(sign(match[1]), Buffer.from(match[2], 'hex'))) {
        return null
    }

    const path = Buffer.from(match[1], 'base64url').toString('utf8')
    return isAbsolute(path) && coverArtContentType(path) ? path : null
}
