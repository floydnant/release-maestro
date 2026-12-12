/** @import { Finding } from './scan-types.mjs' */
/** @import { Group, NpmOutcome, AppliedFix, RemediationReport } from './remediation-types.mjs' */
/** @import { Lockfile } from './package-graphs.mjs' */
/** @typedef {(command: string, args: string[], options?: {allowed?: number[]; includeStderr?: boolean}) => string} RunCommand */
/** @typedef {(url: string, body?: unknown) => Promise<unknown>} FetchJson */
/** @typedef {Map<string, Buffer>} InputSnapshot */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { parse, parseAllDocuments, parseDocument } from 'yaml'
import { errorMessage, hasMessage } from './errors.mjs'
import { planNodeSecurityUpdate } from '../node-runtime.mjs'
import {
    advisorySchema,
    registrySchema,
    applyFirstEligibleFix,
    applyVerifiedFix,
    currentPrContainsMain,
    dependencyInputs,
    eligibleVersions,
    isActionable,
    isStableVersion,
    lockVersions,
    npmFindings,
    pnpmVerdict,
    RejectedFix,
    remediationBody,
    scopedOverrides,
    targetsGroup,
    verifiedRemediation,
    withoutPatchArtifacts,
    withoutPatches,
} from './remediation.mjs'

const findingSchema = z.looseObject({
    ecosystem: z.string(),
    name: z.string(),
    version: z.string(),
    id: z.string(),
    status: z.enum(['blocked', 'accepted', 'informational']),
    reason: z.string().optional(),
    expires: z.string().optional(),
    summary: z.string().optional(),
})

const exceptionsPath = 'tools/security/exceptions.json'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// Runs a command synchronously. Structured output callers read stdout; scanner diagnostics need stderr too.
/**
 * @param {string} cwd
 * @returns {RunCommand}
 */
const runIn =
    cwd =>
    (command, args, { allowed = [0], includeStderr = false } = {}) => {
        const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
        if (result.error) throw result.error
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
        if (result.status === null || !allowed.includes(result.status))
            throw new Error(`${command} failed (${result.status}): ${output}`)
        return includeStderr ? output : result.stdout
    }

// GETs JSON, or POSTs `body` as JSON when one is given.
/** @type {FetchJson} */
const request = async (url, body) => {
    const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        ...(body
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
    })
    if (!response.ok) throw new Error(`Request failed: ${response.status} ${url}`)
    return response.json()
}

/** @param {string} path */
const json = path => JSON.parse(readFileSync(path, 'utf8'))

// pnpm-lock.yaml can hold several YAML documents, so parse all of them.
/**
 * @param {string} source
 * @returns {Lockfile[]}
 */
const documents = source =>
    parseAllDocuments(source).map(document => {
        if (document.errors.length) throw document.errors[0]
        return document.toJS()
    })

// Plans (`plan`) or applies (`apply`) verified npm fixes and official Node security updates, one package group at a time, then
// writes dist/security/remediation.json and remediation-pr.md. In apply mode, a failed package restores the
// inputs from before its own attempt, and a failure that aborts the run restores the inputs it started from.
//
// The command, registry, and clock seams let tests drive the orchestration in a temporary checkout.
/**
 * @param {string | undefined} mode
 * @param {{root?: string; run?: RunCommand; fetchJson?: FetchJson; now?: Date; log?: (message: string) => void}} [options]
 */
export const remediate = async (
    mode,
    {
        root = repositoryRoot,
        run = runIn(root),
        fetchJson = request,
        now = new Date(),
        log = console.log,
    } = {},
) => {
    if (mode !== 'plan' && mode !== 'apply') throw new Error('Usage: remediate.mjs plan|apply')

    const output = join(root, 'dist/security')
    /** @param {string} path */
    const readText = path => readFileSync(join(root, path), 'utf8')
    /** @param {string} path */
    const read = path => readFileSync(join(root, path))
    /** @param {InputSnapshot} inputs */
    const restore = inputs => {
        for (const [file, bytes] of inputs) writeFileSync(join(root, file), bytes)
    }
    const snapshot = () => new Map(dependencyInputs.map(path => [path, read(path)]))
    // Removes the allowances, patch files and tests that only the unregistered patches owned. Each
    // rollback snapshot first records their bytes, so restoring it brings them back.
    /**
     * @param {string[]} replaced
     * @param {string} workspaceBefore
     * @param {string} workspaceAfter
     * @param {InputSnapshot[]} snapshots
     */
    const removePatchArtifacts = (replaced, workspaceBefore, workspaceAfter, snapshots) => {
        /**
         * @param {string} source
         * @returns {Record<string,string>}
         */
        const registrations = source => parse(source)?.patchedDependencies ?? {}
        const cleanup = withoutPatchArtifacts(
            existsSync(join(root, exceptionsPath)) ? json(join(root, exceptionsPath)) : [],
            replaced,
            registrations(workspaceBefore),
            registrations(workspaceAfter),
        )
        const changed = [...(cleanup.allowances.length ? [exceptionsPath] : []), ...cleanup.files]
        for (const file of changed.filter(file => existsSync(join(root, file))))
            for (const inputs of snapshots) if (!inputs.has(file)) inputs.set(file, read(file))
        if (cleanup.allowances.length) {
            writeFileSync(join(root, exceptionsPath), `${JSON.stringify(cleanup.exceptions, null, 4)}\n`)
            run('pnpm', ['exec', 'prettier', '--write', exceptionsPath])
        }
        for (const file of cleanup.files) rmSync(join(root, file), { force: true })
        return cleanup
    }
    /** @param {string} name */
    const lockedVersions = name => lockVersions(documents(readText('pnpm-lock.yaml')), name)
    /**
     * @param {string} path
     * @param {...string} args
     */
    const gh = (path, ...args) => run('gh', ['api', ...args, `repos/${process.env.GH_REPO}/${path}`])
    // A new run or a rollback invalidates reports describing the previous dependency inputs.
    const discardReports = () => {
        for (const file of ['remediation.json', 'remediation-pr.md', 'osv.json', 'findings.json'])
            rmSync(join(output, file), { force: true })
    }

    /** @returns {Finding[]} */
    const scan = () => {
        let diagnostics = ''
        try {
            // Exit 1 can mean findings or a scanner failure. Only a valid report establishes completion.
            diagnostics = run(process.execPath, ['tools/security/cli.mjs', 'scan'], {
                allowed: [0, 1],
                includeStderr: true,
            })
            const findings = json(join(output, 'findings.json'))
            if (!Array.isArray(findings)) throw new Error('Scanner findings report must be an array')
            return z.array(findingSchema).parse(findings)
        } catch (error) {
            discardReports()
            throw new Error(
                `Security scan failed: ${errorMessage(error)}${diagnostics ? `\n${diagnostics}` : ''}`,
                {
                    cause: error,
                },
            )
        }
    }

    // A version is safe when OSV knows no active (non-withdrawn) advisory for it.
    // A paginated response means the list is incomplete, so it never counts as safe.
    /**
     * @param {string} name
     * @param {string} version
     */
    const safeVersion = async (name, version) => {
        const response = await fetchJson('https://api.osv.dev/v1/query', {
            package: { name, ecosystem: 'npm' },
            version,
        })
        const parsed = z
            .strictObject({
                next_page_token: z.string().optional(),
                vulns: z.array(z.object({ withdrawn: z.string().optional() })).optional(),
            })
            .safeParse(response)
        if (!parsed.success) throw new Error('Invalid OSV response')
        return !parsed.data.next_page_token && !(parsed.data.vulns ?? []).some(v => !v.withdrawn)
    }

    // --- Preflight and baseline ---

    discardReports()
    if (mode === 'apply' && run('git', ['status', '--porcelain', '--', ...dependencyInputs]).trim())
        throw new Error('Commit dependency input changes before applying remediation')
    run('make', ['dependency-policy-check'])

    const config = parseDocument(readText('pnpm-workspace.yaml'))
    if (config.errors.length) throw config.errors[0]
    const age = config.get('minimumReleaseAge')
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0)
        throw new Error('pnpm-workspace.yaml needs a non-negative minimumReleaseAge in minutes')

    const originalInputs = snapshot()
    const originalFindings = scan()
    // Each verified fix replaces `currentFindings`, so later groups are judged against the updated inputs.
    let currentFindings = originalFindings
    /** @type {RemediationReport} */
    const report = {
        mode,
        packages: [],
        otherFindings: originalFindings.filter(f => f.ecosystem !== 'npm' && isActionable(f)),
    }

    // --- Open Dependabot PRs ---

    // Read only Dependabot PRs. Never execute code or install packages from a PR branch.
    /** @type {{headRefOid: string; url: string}[]} */
    const dependabotPrs = process.env.SECURITY_DEPENDABOT_PRS ? json(process.env.SECURITY_DEPENDABOT_PRS) : []
    const mainRevision = run('git', ['rev-parse', 'HEAD']).trim()
    const dependabotLocks = dependabotPrs
        .filter(pr => currentPrContainsMain(JSON.parse(gh(`compare/${mainRevision}...${pr.headRefOid}`))))
        .map(pr => ({
            ...pr,
            // The raw media type still returns lockfiles above the 1 MB JSON contents limit.
            documents: documents(
                gh(
                    `contents/pnpm-lock.yaml?ref=${pr.headRefOid}`,
                    '-H',
                    'Accept: application/vnd.github.raw+json',
                ),
            ),
        }))

    // A PR covers a group when its lockfile drops every vulnerable version and every version it locks is safe.
    /** @param {Group} group */
    const coveringPr = async group => {
        for (const pr of dependabotLocks) {
            const versions = lockVersions(pr.documents, group.name)
            if (versions.some(version => group.versions.includes(version))) continue

            let safe = true
            for (const version of versions) if (!(await safeVersion(group.name, version))) safe = false
            if (safe) return pr
        }
        return null
    }

    // --- Fix strategies, each verified by applyVerifiedFix ---

    /** @param {string[]} args */
    const pnpm = args => {
        try {
            run('pnpm', args)
        } catch (error) {
            if (!hasMessage(error)) throw error
            throw pnpmVerdict(error)
        }
    }

    // Lets pnpm move the package within its existing ranges, without touching package.json.
    /**
     * @param {Group} group
     * @param {string} target
     */
    const updateLockfile = (group, target) => {
        const locked = lockedVersions(group.name)
        pnpm([
            'update',
            group.name,
            '--depth',
            '100',
            '--lockfile-only',
            '--ignore-scripts',
            '--no-save',
            '-r',
        ])

        // pnpm picks the highest version in range. Only the target passed the OSV check, so any other new
        // version sends the attempt to the override.
        const unvetted = lockedVersions(group.name).filter(
            version => !locked.includes(version) && version !== target,
        )
        if (unvetted.length) throw new RejectedFix(`pnpm update resolved unvetted ${unvetted.join(', ')}`)
    }

    // Pins the vulnerable versions to `target` through pnpm-workspace.yaml overrides.
    /**
     * @param {Group} group
     * @param {string} target
     */
    const overrideVersions = (group, target) => {
        writeFileSync(
            join(root, 'pnpm-workspace.yaml'),
            scopedOverrides(readText('pnpm-workspace.yaml'), group, target),
        )
        pnpm(['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts'])
    }

    // The policy check is offline, so a failure is always a verdict on the candidate.
    const checkPolicy = () => {
        try {
            run('make', ['dependency-policy-check'])
        } catch (error) {
            throw new RejectedFix(errorMessage(error))
        }
    }

    // --- One package group ---

    // Returns the group's outcome. Throws only for failures that leave the outcome unknown, such as a failed
    // network lookup, a scanner crash, or a pnpm network error.
    /**
     * @param {Group} group
     * @param {InputSnapshot} before
     * @returns {Promise<Omit<NpmOutcome,'name'>>}
     */
    const remediateGroup = async (group, before) => {
        if (!currentFindings.some(finding => targetsGroup(finding, group)))
            return { status: 'fixed', reason: 'Verified by the full scan', method: 'earlier fix in this run' }

        const pr = await coveringPr(group)
        if (pr) return { status: 'covered', reason: `Existing Dependabot PR: ${pr.url}` }

        const prereleases = group.versions.filter(version => !isStableVersion(version))
        if (prereleases.length)
            return {
                status: 'unresolved',
                reason: `Installed prerelease ${prereleases.join(', ')} needs manual remediation.`,
            }

        const advisories = await Promise.all(
            group.ids.map(async id =>
                advisorySchema.parse(
                    await fetchJson(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`),
                ),
            ),
        )
        const registry = registrySchema.parse(
            await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(group.name)}`),
        )
        const candidates = eligibleVersions(group, advisories, registry, age, now)

        // The last rejection explains why no candidate was used.
        let unresolvedReason = 'No eligible published fix; retry daily.'
        const result = await applyFirstEligibleFix(candidates, {
            isSafe: target => safeVersion(group.name, target),
            apply: /** @returns {AppliedFix | {planned: true}} */ target => {
                log(`ATTEMPT ${group.name}@${target}`)
                if (mode === 'plan') return { planned: true }
                // Each strategy starts from restored inputs, so each one unregisters the replaced patches and
                // removes what they owned: the allowance, the patch file and its regression tests. Every scan
                // then verifies that nothing they owned lingers.
                /** @type {string[]} */
                let removed = []
                /** @type {{allowances: string[]; files: string[]}} */
                let artifacts = { allowances: [], files: [] }
                const unregisterPatches = () => {
                    const source = readText('pnpm-workspace.yaml')
                    const result = withoutPatches(source, group)
                    removed = result.removed
                    if (!removed.length) return
                    writeFileSync(join(root, 'pnpm-workspace.yaml'), result.source)
                    artifacts = removePatchArtifacts(removed, source, result.source, [before, originalInputs])
                }
                const fix = applyVerifiedFix(currentFindings, group, {
                    update: () => {
                        unregisterPatches()
                        updateLockfile(group, target)
                        // A retained version without its patch fails patch verification instead of the rescan.
                        if (
                            removed.length &&
                            lockedVersions(group.name).some(v => group.versions.includes(v))
                        )
                            throw new RejectedFix(
                                'pnpm update retained a version whose patch was unregistered',
                            )
                    },
                    override: () => {
                        unregisterPatches()
                        overrideVersions(group, target)
                    },
                    scan,
                    restore: () => restore(before),
                    policy: checkPolicy,
                })
                return removed.length
                    ? {
                          ...fix,
                          removedPatches: removed,
                          removedAllowances: artifacts.allowances,
                          removedFiles: artifacts.files,
                      }
                    : fix
            },
            // A rejected attempt has already restored the inputs that `currentFindings` describes.
            rejected: (target, error) => {
                unresolvedReason = error.message
                log(`RETRY ${group.name}@${target}: ${error.message.split('\n')[0]}`)
            },
        })
        if (!result) return { status: 'unresolved', reason: unresolvedReason }

        if ('planned' in result)
            return { status: 'planned', reason: `Eligible fix: ${result.target}`, target: result.target }
        const { findings, ...applied } = result
        currentFindings = findings
        return { status: 'fixed', reason: 'Verified by the full scan', ...applied }
    }

    // --- Run every group, then re-verify the combined result ---

    try {
        for (const group of npmFindings(originalFindings)) {
            const before = snapshot()
            /** @type {Omit<NpmOutcome,'name'>} */
            let outcome
            try {
                outcome = await remediateGroup(group, before)
            } catch (error) {
                // The publisher keeps an existing remediation branch when any group failed.
                restore(before)
                outcome = { status: 'failed', reason: errorMessage(error) }
            }
            report.packages.push({ ...group, ...outcome })
        }

        // Leave reports describing the final inputs, and re-verify every fix against them.
        if (mode === 'apply') {
            const finalFindings = scan()
            const fixed = report.packages
                .filter(item => 'ids' in item)
                .filter(item => item.status === 'fixed')
            if (fixed.some(item => !verifiedRemediation(originalFindings, finalFindings, item)))
                throw new Error('The final scan invalidated remediation')

            const finalLock = documents(readText('pnpm-lock.yaml'))
            for (const item of fixed) item.resolvedVersions = lockVersions(finalLock, item.name)
            report.removedAllowances = fixed.flatMap(item => item.removedAllowances ?? [])
            report.removedFiles = fixed.flatMap(item => item.removedFiles ?? []).sort()
        }

        // Runtime updates share the same rollback, report and bot PR as npm fixes.
        // A metadata failure is unknown, so preserve an existing bot PR through a failed outcome.
        const beforeRuntime = snapshot()
        try {
            const manifest = json(join(root, 'package.json'))
            const [releases, schedule] = await Promise.all([
                fetchJson('https://nodejs.org/dist/index.json'),
                fetchJson('https://raw.githubusercontent.com/nodejs/Release/main/schedule.json'),
            ])
            const runtime = planNodeSecurityUpdate(
                manifest.engines?.node,
                readText('.node-version').trim(),
                releases,
                schedule,
                now,
            )
            if (mode === 'apply' && runtime.packages.some(item => item.status === 'fixed')) {
                manifest.engines.node = runtime.range
                writeFileSync(join(root, 'package.json'), JSON.stringify(manifest, null, 4) + '\n')
                writeFileSync(join(root, '.node-version'), runtime.pin + '\n')
                run('make', ['dependency-policy-check'])
            }
            for (const item of runtime.packages) {
                report.packages.push({
                    ...item,
                    ecosystem: 'Node.js',
                    status: mode === 'plan' && item.status === 'fixed' ? 'planned' : item.status,
                    reason: `Official LTS security release: ${item.target}`,
                })
            }
        } catch (error) {
            if (mode === 'apply') restore(beforeRuntime)
            report.packages.push({ name: 'Node.js runtime', status: 'failed', reason: errorMessage(error) })
        }

        // --- Reports ---

        mkdirSync(output, { recursive: true })
        writeFileSync(join(output, 'remediation.json'), `${JSON.stringify(report, null, 2)}\n`)
        writeFileSync(join(output, 'remediation-pr.md'), remediationBody(report))
        for (const item of report.packages) log(`${item.status.toUpperCase()} ${item.name}: ${item.reason}`)
        log('Reports: dist/security/remediation.json and remediation-pr.md')
        return report
    } catch (error) {
        try {
            if (mode === 'apply') {
                restore(originalInputs)
                if (!hasMessage(error))
                    throw new Error(`${String(error)}; all dependency changes were restored`, {
                        cause: error,
                    })
                error.message = `${error.message}; all dependency changes were restored`
            }
        } finally {
            discardReports()
        }
        throw error
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    remediate(process.argv[2]).catch(error => {
        console.error(error.message)
        process.exitCode = 1
    })
}
