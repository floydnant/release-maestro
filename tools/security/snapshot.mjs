/** @import { Lockfile, CargoMetadata, Component } from './package-graphs.mjs' */
/** @typedef {{package_url: string; relationship: string; scope: string; dependencies: string[]}} Resolved */

// Syft supplies package identities and runtime scope; package-manager graphs supply directed edges.
/**
 * @param {{components: Component[]}} bom
 * @param {Lockfile[]} documents
 * @param {CargoMetadata<{pkg: string}>} metadata
 */
export const dependencySnapshot = (bom, documents, metadata) => {
    /** @param {string} prefix */
    const manifest = prefix => {
        const name = prefix === 'pkg:npm/' ? 'pnpm-lock.yaml' : 'apps/metadata-engine/Cargo.lock'
        /** @type {Record<string, Resolved>} */
        const resolved = Object.fromEntries(
            bom.components.flatMap(component => {
                if (!component.purl?.startsWith(prefix)) return []
                const scope = component.properties?.find(
                    property => property.name === 'release-maestro:dependency-scope',
                )?.value
                if (!scope) throw new Error(`Dependency snapshot missing scope for ${component.purl}`)
                return [
                    [
                        component.purl,
                        {
                            package_url: component.purl,
                            relationship: 'indirect',
                            scope: scope === 'runtime' ? 'runtime' : 'development',
                            dependencies: [],
                        },
                    ],
                ]
            }),
        )
        return { name, resolved, file: { source_location: name } }
    }
    const npm = manifest('pkg:npm/')
    const cargo = manifest('pkg:cargo/')
    const keys = new Map(
        bom.components.map(component => [
            `${component.purl?.startsWith('pkg:npm/') ? 'npm' : 'cargo'}:${component.name}@${component.version}`,
            component.purl,
        ]),
    )
    /**
     * @param {string} ecosystem
     * @param {string} name
     * @param {string} version
     */
    const purl = (ecosystem, name, version) => {
        let resolved = version.split('(')[0].replace(/^npm:/, '')
        const separator = resolved.indexOf('@', 1)
        if (ecosystem === 'npm' && separator >= 0) {
            name = resolved.slice(0, separator)
            resolved = resolved.slice(separator + 1)
        }
        const key = `${ecosystem}:${name}@${resolved}`
        const value = keys.get(key)
        if (!value) throw new Error(`Dependency snapshot omitted ${key}`)
        return value
    }
    /**
     * @param {Record<string, Resolved>} resolved
     * @param {string} parent
     * @param {string[]} children
     */
    const addEdges = (resolved, parent, children) => {
        resolved[parent].dependencies = [...new Set([...resolved[parent].dependencies, ...children])]
    }
    for (const lock of documents) {
        for (const importer of Object.values(lock.importers ?? {})) {
            for (const [name, entry] of Object.entries({
                ...importer.dependencies,
                ...importer.devDependencies,
                ...importer.optionalDependencies,
                ...importer.packageManagerDependencies,
            }))
                npm.resolved[purl('npm', name, entry.version)].relationship = 'direct'
        }
        for (const [key, snapshot] of Object.entries(lock.snapshots ?? {})) {
            const separator = key.indexOf('@', 1)
            const parent = purl('npm', key.slice(0, separator), key.slice(separator + 1))
            const children = Object.entries({
                ...snapshot.dependencies,
                ...snapshot.optionalDependencies,
            }).map(([name, version]) => purl('npm', name, version))
            addEdges(npm.resolved, parent, children)
        }
    }
    const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]))
    /** @param {string} id */
    const cargoPurl = id => {
        const pkg = packages.get(id)
        if (!pkg) throw new Error(`Dependency snapshot omitted Cargo package ${id}`)
        return purl('cargo', pkg.name, pkg.version)
    }
    for (const node of metadata.resolve.nodes) {
        const children = node.deps.map(dependency => cargoPurl(dependency.pkg))
        if (node.id === metadata.resolve.root) {
            for (const child of children) cargo.resolved[child].relationship = 'direct'
        } else {
            addEdges(cargo.resolved, cargoPurl(node.id), children)
        }
    }
    for (const entry of [npm, cargo]) {
        if (!Object.keys(entry.resolved).length) throw new Error(`Empty dependency snapshot: ${entry.name}`)
    }
    return Object.fromEntries([npm, cargo].map(entry => [entry.name, entry]))
}
