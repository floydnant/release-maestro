import { writeWindowsReport } from './windows-report'
import { randomUUID } from 'node:crypto'
import { lstat, open, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, win32 } from 'node:path'

export function safeReportPath(
    path: string,
    protectedPaths: string[],
    windows = process.platform === 'win32',
) {
    const paths = windows ? win32 : posix
    if (!paths.isAbsolute(path) || !/\.jsonl$/i.test(path)) return false
    const name = paths.basename(path)
    if (
        windows &&
        (!/^[a-z]:\\/i.test(path) ||
            path.slice(2).includes(':') ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(name))
    )
        return false
    return protectedPaths.every(root => {
        const rel = paths.relative(root.normalize().toLowerCase(), path.normalize().toLowerCase())
        return paths.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + paths.sep)
    })
}

/** Only native dialog results reach this point. Do not follow a link at the destination,
 * truncate an existing report or make an overwrite inherit its old public mode. */
export async function writeReport(
    path: string,
    pages: readonly string[],
    roots: string[],
    signal: AbortSignal,
) {
    signal.throwIfAborted()
    if (!isAbsolute(path) || !safeReportPath(path, roots)) throw new Error('Invalid destination')
    const directory = await realpath(dirname(path))
    const destination = join(directory, basename(path))
    const protectedPaths = await Promise.all(
        roots.map(root =>
            realpath(root).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return root
                throw error
            }),
        ),
    )
    if (!safeReportPath(destination, protectedPaths)) throw new Error('Reserved destination')
    const stat = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
    })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid file')
    const temporary = join(directory, '.maestro-' + randomUUID() + '.tmp')
    let created = false
    try {
        signal.throwIfAborted()
        if (process.platform === 'win32') {
            await writeWindowsReport(temporary, pages, signal, () => {
                created = true
            })
        } else {
            const file = await open(temporary, 'wx', 0o600)
            created = true
            try {
                for (const page of pages) {
                    signal.throwIfAborted()
                    await file.writeFile(page)
                }
                await file.sync()
            } finally {
                await file.close()
            }
        }
        signal.throwIfAborted()
        await rename(temporary, destination)
    } catch (error) {
        if (created) await rm(temporary, { force: true }).catch(() => undefined)
        throw error
    }
}
