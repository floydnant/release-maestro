interface Package {
    ecosystem: string
    name: string
    version: string
}

export interface Vulnerability {
    id: string
    modified?: string
    summary?: string
    aliases?: string[]
    severity?: unknown[]
    affected?: { database_specific?: { informational?: string } }[]
}

export interface Scan {
    results?: {
        source: { path: string }
        packages: { package: Package; vulnerabilities?: Vulnerability[] }[]
    }[]
}

export interface Finding extends Package {
    id: string
    status: 'blocked' | 'informational' | 'accepted'
    summary?: string
    reason?: string
    expires?: string
}

export interface Patch {
    path: string
    sha256: string
    since: string
    advisoryModified: string
    tests: string[]
}

export interface Exception extends Package {
    id: string
    reason: string
    reviewed: string
    expires: string
    patch?: Patch
}
