export type { Vulnerability, Finding } from './scan-report.mjs'

interface Package {
    ecosystem: string
    name: string
    version: string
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
