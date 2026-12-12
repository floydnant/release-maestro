/** @import { Exception, Finding } from './scan-types.mjs' */
import { scanResults } from './scan-report.mjs'

const day = 24 * 60 * 60 * 1000
// Every acceptance is re-reviewed at least this often. Renewals set a new review date.
export const maxAcceptanceDays = 30

// Parses a strict UTC calendar date, or returns null.
/** @param {unknown} value */
const utcDate = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
    const date = new Date(`${value}T00:00:00Z`)
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null
}

/** @param {unknown} value
 * @returns {value is Record<string, unknown>} */
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** @type {(exceptions: unknown, now?: Date) => asserts exceptions is Exception[]} */
export const validateExceptions = (exceptions, now = new Date()) => {
    if (!Array.isArray(exceptions)) throw new Error('Security exceptions must be an array')
    const keys = new Set()
    for (const exception of exceptions) {
        if (!isRecord(exception)) throw new Error('Security exception must be an object')
        for (const field of ['ecosystem', 'name', 'version', 'id', 'reason']) {
            if (typeof exception[field] !== 'string' || !exception[field].trim()) {
                throw new Error(`Security exception requires ${field}`)
            }
        }
        if (typeof exception.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(exception.expires)) {
            throw new Error(`Security exception requires an expiry date: ${exception.id}`)
        }
        const expires = utcDate(exception.expires)
        if (!expires) throw new Error(`Invalid security exception expiry: ${exception.id}`)
        // A future review date would stretch the window, so it is rejected; an old one only shortens it.
        const reviewed = utcDate(exception.reviewed)
        if (!reviewed || reviewed > now)
            throw new Error(`Security exception requires a past review date: ${exception.id}`)
        if (expires.getTime() - reviewed.getTime() > maxAcceptanceDays * day)
            throw new Error(
                `Security exception expires more than ${maxAcceptanceDays} days after review: ${exception.id}`,
            )
        if ('patch' in exception) {
            const patch = exception.patch
            if (!isRecord(patch)) throw new Error(`Invalid security patch binding: ${exception.id}`)
            const since = utcDate(patch.since)
            if (
                exception.ecosystem !== 'npm' ||
                typeof patch.path !== 'string' ||
                !/^patches\/[a-zA-Z0-9_@.+-]+\.patch$/.test(patch.path) ||
                typeof patch.sha256 !== 'string' ||
                !/^[a-f0-9]{64}$/.test(patch.sha256) ||
                !since ||
                since > reviewed ||
                typeof patch.advisoryModified !== 'string' ||
                !Number.isFinite(Date.parse(patch.advisoryModified)) ||
                !Array.isArray(patch.tests) ||
                !patch.tests.length ||
                new Set(patch.tests).size !== patch.tests.length ||
                patch.tests.some(
                    /** @param {unknown} test */ test =>
                        typeof test !== 'string' ||
                        !/^tools\/security-patches\/[a-zA-Z0-9_@.+-]+\.test\.mjs$/.test(test),
                )
            )
                throw new Error(`Invalid security patch binding: ${exception.id}`)
        }
        const key = JSON.stringify([exception.ecosystem, exception.name, exception.version, exception.id])
        if (keys.has(key)) throw new Error(`Duplicate security exception: ${exception.id}`)
        keys.add(key)
    }
}

/**
 * @param {unknown} report
 * @param {Exception[]} exceptions
 * @returns {Finding[]}
 */
export const evaluateScan = (report, exceptions, now = new Date()) => {
    validateExceptions(exceptions, now)
    if (!isRecord(report) || !Array.isArray(report.results))
        throw new Error('Invalid OSV report: missing results')
    const results = scanResults.safeParse(report.results)
    if (!results.success) throw new Error(`Invalid OSV report: ${results.error.message}`)
    // A scan that silently drops an ecosystem must never pass the gate.
    for (const [lockfile, ecosystem] of Object.entries({
        'pnpm-lock.yaml': 'npm',
        'Cargo.lock': 'crates.io',
    })) {
        const covered = results.data.some(
            result =>
                result.source.path.replaceAll('\\', '/').endsWith(`/${lockfile}`) &&
                result.packages.some(entry => entry.package.ecosystem === ecosystem),
        )
        if (!covered) throw new Error(`OSV did not report ${ecosystem} packages from ${lockfile}`)
    }
    /** @type {Finding[]} */
    const findings = []
    for (const result of results.data) {
        for (const entry of result.packages) {
            for (const vulnerability of entry.vulnerabilities ?? []) {
                const pkg = entry.package
                const match = exceptions.find(
                    item =>
                        item.ecosystem === pkg.ecosystem &&
                        item.name === pkg.name &&
                        item.version === pkg.version &&
                        item.id === vulnerability.id &&
                        new Date(`${item.expires}T00:00:00Z`) > now,
                )
                // A patch was reviewed against one advisory revision. An amended advisory can describe a
                // vector the patch does not block, so it needs a new review before it is accepted again.
                const patch = match?.patch
                const advisoryChanged = patch && patch.advisoryModified !== vulnerability.modified
                const exception = advisoryChanged ? undefined : match
                // RustSec maintenance notices are useful but are not security vulnerabilities.
                const informational =
                    pkg.ecosystem === 'crates.io' &&
                    vulnerability.id.startsWith('RUSTSEC-') &&
                    vulnerability.affected?.some(affected =>
                        ['unmaintained', 'notice'].includes(affected.database_specific?.informational ?? ''),
                    ) &&
                    !vulnerability.severity?.length &&
                    !vulnerability.aliases?.some(alias => alias.startsWith('CVE-'))
                findings.push({
                    ...pkg,
                    id: vulnerability.id,
                    summary: vulnerability.summary,
                    status: exception ? 'accepted' : informational ? 'informational' : 'blocked',
                    ...(exception ? { expires: exception.expires, reason: exception.reason } : {}),
                    ...(advisoryChanged
                        ? {
                              reason: `Advisory modified ${vulnerability.modified ?? 'unknown'} after the patch review (${patch.advisoryModified})`,
                          }
                        : {}),
                })
            }
        }
    }
    return findings
}
