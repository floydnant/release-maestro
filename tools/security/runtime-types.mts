export interface ElectronRelease {
    version: string
    chrome?: string | null
    node?: string | null
    fullDate?: string | null
}
export interface Upstream {
    electron: ElectronRelease[]
    chrome: string
    releases?: unknown[]
    timingError?: string
    now?: Date
}
export interface Runtime {
    package: string
    packageVersion?: string
    browser?: string
    browserVersion: string
    node?: string
}
export type Status = 'current' | 'update-pending' | 'review-required'
export interface Assessment extends Runtime {
    status: Status
    reason: string
    latestBrowserVersion?: string
    latestPackageVersion?: string
    updateDueAt?: string
    timingUnavailable?: string
}
