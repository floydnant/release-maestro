import { net, type Session, type WebFrameMain } from 'electron'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { coverArtContentType, coverArtOrigin, resolveCoverArtPath } from './cover-art-url'
import { rendererAppName, rendererAppPort } from './constants'
import { rendererScheme } from './renderer-scheme'

const packagedOrigin = `${rendererScheme}://app`
const developmentOrigin = `http://localhost:${rendererAppPort}`
const rendererRoot = join(__dirname, '..', rendererAppName)

export function rendererOrigin(packaged: boolean): string {
    return packaged ? packagedOrigin : developmentOrigin
}

export function isRendererUrl(url: string, packaged: boolean): boolean {
    try {
        const { protocol, host } = new URL(url)
        const expected = new URL(rendererOrigin(packaged))
        return protocol === expected.protocol && host === expected.host
    } catch {
        return false
    }
}

export function isRendererFrame(frame: WebFrameMain, packaged: boolean): boolean {
    return frame.origin === rendererOrigin(packaged) && isRendererUrl(frame.url, packaged)
}

// Bandcamp audio is fetched by the media element. Feed artwork and favicons may be on other HTTPS hosts.
const contentSecurityPolicy = (development: boolean) =>
    [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://pro.fontawesome.com",
        "font-src 'self' https://pro.fontawesome.com",
        `img-src 'self' data: https: ${coverArtOrigin}`,
        'media-src https://*.bcbits.com',
        `connect-src 'self'${development ? ` ws://localhost:${rendererAppPort}` : ''}`,
        "base-uri 'self'",
        "form-action 'none'",
        "frame-ancestors 'none'",
    ].join('; ')

export function configureRendererProtocol(session: Session, packaged: boolean): void {
    session.protocol.handle(rendererScheme, async request => {
        if (request.method !== 'GET') return new Response(null, { status: 405 })
        const url = new URL(request.url)
        if (url.host === 'cover-art') return serveCoverArt(url.pathname)
        if (packaged && url.host === 'app') return serveApp(url.pathname, request.headers)
        return notFound()
    })

    if (!packaged) {
        session.webRequest.onHeadersReceived({ urls: [`${developmentOrigin}/*`] }, (details, callback) => {
            if (details.resourceType !== 'mainFrame') return callback({})
            callback({
                responseHeaders: {
                    ...details.responseHeaders,
                    'Content-Security-Policy': [contentSecurityPolicy(true)],
                },
            })
        })
    }
}

const notFound = () => new Response(null, { status: 404 })

async function serveCoverArt(pathname: string): Promise<Response> {
    const coverPath = resolveCoverArtPath(pathname)
    if (!coverPath) return notFound()
    try {
        const path = await realpath(coverPath)
        const contentType = coverArtContentType(path)
        if (!contentType) return notFound()
        const entry = await lstat(path)
        if (!entry.isFile()) return notFound()

        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
        try {
            const opened = await file.stat()
            if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
                await file.close()
                return notFound()
            }
            // Node's byte stream is a Fetch body. The Node and DOM BYOB reader types differ.
            const body = file.readableWebStream({ autoClose: true }) as unknown as ReadableStream<Uint8Array>
            return new Response(body, {
                headers: {
                    'Content-Type': contentType,
                    'Content-Security-Policy': "default-src 'none'; sandbox",
                    'X-Content-Type-Options': 'nosniff',
                },
            })
        } catch (error) {
            await file.close()
            throw error
        }
    } catch {
        return notFound()
    }
}

async function serveApp(pathname: string, requestHeaders: Headers): Promise<Response> {
    try {
        const path = resolve(rendererRoot, `.${decodeURIComponent(pathname)}`)
        const localPath = relative(rendererRoot, path)
        if (localPath === '..' || localPath.startsWith(`..${sep}`) || isAbsolute(localPath)) return notFound()

        const isDocument =
            localPath === '' ||
            localPath === 'index.html' ||
            requestHeaders.get('sec-fetch-dest') === 'document' ||
            (!extname(localPath) && requestHeaders.get('accept')?.includes('text/html'))
        const file = isDocument ? join(rendererRoot, 'index.html') : path
        if (!(await lstat(file)).isFile()) return notFound()
        const response = await net.fetch(pathToFileURL(file).href)
        const headers = new Headers(response.headers)
        headers.set('X-Content-Type-Options', 'nosniff')
        if (isDocument) headers.set('Content-Security-Policy', contentSecurityPolicy(false))
        return new Response(response.body, { status: response.status, headers })
    } catch {
        return notFound()
    }
}
