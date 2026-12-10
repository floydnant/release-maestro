import { __unstable__loadDesignSystem, compile } from '@tailwindcss/node'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { runAsWorker } from 'synckit'

/** @typedef {{ designSystem: Awaited<ReturnType<typeof __unstable__loadDesignSystem>>, dependencies: Map<string, string|null> }} CachedDesignSystem */
/** @typedef {{ operation: 'authority', stylesheetPath: string }} AuthorityRequest */
/** @typedef {{ operation: 'isClass' | 'isThemeVariable', stylesheetPath: string, value: string }} LookupRequest */
/** @typedef {{ classList: string[], dependencies: [string, string|null][] }} AuthorityResponse */

/** @type {Map<string, CachedDesignSystem>} */
const designSystems = new Map()
const require = createRequire(import.meta.url)

/** @param {string} path */
async function fingerprint(path) {
    try {
        const metadata = await stat(path, { bigint: true })
        return `${metadata.mtimeNs}:${metadata.size}`
    } catch {
        return null
    }
}

/** @param {CachedDesignSystem} entry */
async function isCurrent(entry) {
    for (const [path, previous] of entry.dependencies) {
        if ((await fingerprint(path)) !== previous) return false
    }
    return true
}

/** @param {string} stylesheetPath */
async function getDesignSystem(stylesheetPath) {
    const cached = designSystems.get(stylesheetPath)
    if (cached && (await isCurrent(cached))) return cached
    if (cached) {
        for (const path of cached.dependencies.keys()) delete require.cache[path]
    }

    const base = dirname(stylesheetPath)
    const css = await readFile(stylesheetPath, 'utf8')
    const paths = new Set([stylesheetPath])
    await compile(css, { base, onDependency: path => paths.add(path) })

    const designSystem = await __unstable__loadDesignSystem(css, { base })
    const dependencies = new Map(
        await Promise.all(
            [...paths].map(async path => /** @type {const} */ ([path, await fingerprint(path)])),
        ),
    )
    const loaded = { dependencies, designSystem }
    designSystems.set(stylesheetPath, loaded)
    return loaded
}

/** @param {string} value
 * @returns {value is `--${string}`} */
const isCustomProperty = value => value.startsWith('--')

/** @overload @param {AuthorityRequest} request @returns {Promise<AuthorityResponse>} */
/** @overload @param {LookupRequest} request @returns {Promise<boolean>} */
/** @param {AuthorityRequest|LookupRequest} request @returns {Promise<AuthorityResponse|boolean>} */
async function query(request) {
    const authority = await getDesignSystem(request.stylesheetPath)
    const { designSystem } = authority

    switch (request.operation) {
        case 'authority':
            return {
                classList: designSystem.getClassList().map(([className]) => className),
                dependencies: [...authority.dependencies],
            }
        case 'isClass':
            return designSystem.candidatesToCss([request.value])[0] !== null
        case 'isThemeVariable':
            return isCustomProperty(request.value) && designSystem.theme.get([request.value]) !== null
        default:
            throw new Error('Unknown Tailwind worker operation')
    }
}

runAsWorker(query)
