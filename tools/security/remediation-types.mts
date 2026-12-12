import type { Finding } from './scan-types.mjs'

export interface Group {
    name: string
    versions: string[]
    ids: string[]
}

export interface AppliedFix {
    findings: Finding[]
    method: string
    removedPatches?: string[]
    removedAllowances?: string[]
    removedFiles?: string[]
}

export interface NpmOutcome {
    name: string
    status: 'unresolved' | 'failed' | 'covered' | 'planned' | 'fixed'
    reason?: string
    ecosystem?: never
    removedFiles?: string[]
    removedAllowances?: string[]
    removedPatches?: string[]
    method?: string
    resolvedVersions?: string[]
    target?: string
}

export type PackageOutcome =
    | (NpmOutcome & Group)
    | {
          ecosystem: 'Node.js'
          name: string
          status: 'planned' | 'fixed' | 'current'
          from: string
          target: string
          pinFrom?: string
          reason?: string
      }
    | { name: string; status: 'failed' | 'unresolved'; reason: string; ecosystem?: never }

export interface RemediationReport {
    mode?: string
    packages: PackageOutcome[]
    otherFindings: Finding[]
    removedFiles?: string[]
    removedAllowances?: string[]
}
