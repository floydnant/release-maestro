import { normalizeBandcampReleaseUrl } from '@release-maestro/core'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export function publicReleaseUrl(input: string): string | undefined {
    const url = URL.parse(input)
    if (!url || !/^\/(album|track)\/[^/]+\/?$/.test(url.pathname)) return
    url.username = ''
    url.password = ''
    return normalizeBandcampReleaseUrl(url.href) ?? undefined
}

// Only publish a complete key. A competing first launch may have won the
// link, in which case both processes adopt the same existing file.
async function installKey(path: string) {
    const pending = path + '.' + randomUUID() + '.tmp'
    const file = await open(pending, 'wx', 0o600)
    try {
        try {
            await file.writeFile(randomBytes(32))
            await file.sync()
        } finally {
            await file.close()
        }
        await link(pending, path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error
        })
    } finally {
        await unlink(pending).catch(() => undefined)
    }
}

export async function releaseIdentity(directory: string) {
    const path = join(directory, 'release-identity.key')
    const stat = await lstat(path).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await installKey(path)
        return lstat(path)
    })
    if (!stat.isFile() || stat.size !== 32 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        throw new Error('Invalid diagnostic key')
    const key = await readFile(path)
    if (key.length !== 32) throw new Error('Invalid diagnostic key')
    return (input: string): string | undefined => {
        const url = publicReleaseUrl(input)
        return url ? createHmac('sha256', key).update(url).digest('hex').slice(0, 32) : undefined
    }
}
