import { normalizeBandcampReleaseUrl } from '@release-maestro/core'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'

export function publicReleaseUrl(input: string): string | undefined {
    const url = URL.parse(input)
    if (!url || !/^\/(album|track)\/[^/]+\/?$/.test(url.pathname)) return
    url.username = ''
    url.password = ''
    return normalizeBandcampReleaseUrl(url.href) ?? undefined
}

export async function releaseIdentity(directory: string) {
    const path = join(directory, 'release-identity.key')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
        await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size !== 32 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        throw new Error('Invalid diagnostic key')
    const key = await readFile(path)
    return (input: string): string | undefined => {
        const url = publicReleaseUrl(input)
        return url ? createHmac('sha256', key).update(url).digest('hex').slice(0, 32) : undefined
    }
}
