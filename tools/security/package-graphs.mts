/** Fields read from pnpm lockfile documents. */
interface Importer {
    dependencies?: Record<string, { version: string }>
    devDependencies?: Record<string, { version: string }>
    optionalDependencies?: Record<string, { version: string }>
    packageManagerDependencies?: Record<string, { version: string }>
}

export interface Lockfile {
    packages?: Record<string, unknown>
    snapshots?: Record<
        string,
        { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
    >
    importers?: Record<string, Importer>
    patchedDependencies?: Record<string, string>
}

/** Cargo metadata can supply edges with or without dependency kinds. Only runtime scoping uses kinds. */
export interface CargoMetadata<Edge = { pkg: string; dep_kinds: { kind: string | null }[] }> {
    packages: { id: string; name: string; version: string }[]
    resolve: { root: string; nodes: { id: string; deps: Edge[] }[] }
}

export interface Component {
    name: string
    version: string
    purl?: string
    properties?: { name: string; value: string }[]
}

export interface Bom {
    metadata: { component: { 'bom-ref': string } }
    components: (Component & { 'bom-ref': string })[]
    dependencies?: { ref: string; dependsOn?: string[] }[]
}
