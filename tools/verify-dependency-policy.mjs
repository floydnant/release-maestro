import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { nodeRuntimeErrors } from './node-runtime.mjs'

const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies']
const ignoredDirectories = new Set([
    '.angular',
    '.git',
    '.nx',
    'coverage',
    'dist',
    'node_modules',
    'playwright-report',
    'release',
    'target',
    'test-results',
])
const requiredPnpmSettings = {
    minimumReleaseAge: 4320,
    minimumReleaseAgeIgnoreMissingTime: false,
    minimumReleaseAgeStrict: true,
    minimumReleaseAgeExcludePrune: true,
    trustPolicy: 'no-downgrade',
    trustPolicyIgnoreAfter: 525600,
    trustLockfile: false,
    blockExoticSubdeps: true,
    strictDepBuilds: true,
    autoInstallPeers: false,
    savePrefix: '',
}
const requiredBuildPolicy = new Map([
    ['@parcel/watcher', true],
    ['@pnpm/exe', true],
    ['@swc/core', true],
    ['better-sqlite3', true],
    ['electron', true],
    ['esbuild', true],
    ['lmdb', false],
    ['msgpackr-extract', false],
    ['nx', true],
    ['puppeteer', false],
    ['unrs-resolver', false],
])

/** @param {unknown} specifier */
export const isExactDependencySpecifier = specifier =>
    typeof specifier === 'string' &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(specifier)

/** @param {string} selector */
export const isExactReleaseAgeExclusion = selector =>
    /^(?:@[^/@]+\/)?[^/@]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(selector)

/** @param {string} reference */
export const isPinnedActionReference = reference => {
    if (reference.startsWith('./')) return true
    if (/^docker:\/\/.+@sha256:[0-9a-f]{64}$/.test(reference)) return true
    const separator = reference.lastIndexOf('@')
    return separator > 0 && /^[0-9a-f]{40}$/.test(reference.slice(separator + 1))
}

/**
 * @param {string} directory
 * @param {(path: string) => boolean} predicate
 * @returns {string[]}
 */
const findFiles = (directory, predicate) => {
    const files = []
    for (const entry of readdirSync(directory)) {
        if (ignoredDirectories.has(entry)) continue
        const path = join(directory, entry)
        const metadata = lstatSync(path)
        if (metadata.isSymbolicLink()) {
            if (predicate(path)) files.push(path)
            continue
        }
        if (metadata.isDirectory()) files.push(...findFiles(path, predicate))
        else if (predicate(path)) files.push(path)
    }
    return files
}

/**
 * @param {unknown} steps
 * @returns {unknown[]}
 */
const collectStepReferences = steps => {
    if (!Array.isArray(steps)) return []
    return steps.flatMap(step =>
        step !== null && typeof step === 'object' && Object.hasOwn(step, 'uses') ? [step.uses] : [],
    )
}

/**
 * @param {unknown} document
 * @returns {unknown[]}
 */
const collectActionReferences = document => {
    if (!isRecord(document)) return []

    const jobReferences = Object.values(isRecord(document.jobs) ? document.jobs : {}).flatMap(job => {
        if (!isRecord(job)) return []
        return [...(Object.hasOwn(job, 'uses') ? [job.uses] : []), ...collectStepReferences(job.steps)]
    })
    return [
        ...jobReferences,
        ...collectStepReferences(isRecord(document.runs) ? document.runs.steps : undefined),
    ]
}

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {string} path
 * @param {string} workspaceRoot
 * @param {string[]} errors
 * @returns {unknown}
 */
const readYaml = (path, workspaceRoot, errors) => {
    try {
        return parse(readFileSync(path, 'utf8'))
    } catch (error) {
        errors.push(
            `${relative(workspaceRoot, path)}: invalid YAML (${error instanceof Error ? error.message : String(error)})`,
        )
        return undefined
    }
}

/** @param {string} workspaceRoot */
export const verifyDependencyPolicy = workspaceRoot => {
    /** @type {string[]} */
    const errors = []
    // Nx installs this integrated monorepo from the root manifest only. Library manifests describe
    // package compatibility, so their wildcard dependencies and peer ranges are intentionally not
    // installation constraints and must not duplicate versions owned by the root lockfile.
    const rootManifest = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'))

    const packageManagerMatch =
        typeof rootManifest.packageManager === 'string' &&
        /^pnpm@(\d+\.\d+\.\d+)$/.exec(rootManifest.packageManager)
    if (!packageManagerMatch) {
        errors.push('package.json: packageManager must pin pnpm by exact version')
    } else if (rootManifest.engines?.pnpm !== packageManagerMatch[1]) {
        errors.push(`package.json: engines.pnpm must match packageManager (${packageManagerMatch[1]})`)
    }
    try {
        errors.push(
            ...nodeRuntimeErrors(
                rootManifest.engines?.node,
                readFileSync(join(workspaceRoot, '.node-version'), 'utf8').trim(),
            ),
        )
    } catch {
        errors.push('.node-version must exist and pin a supported Node release')
    }

    const pnpmSettingsPath = join(workspaceRoot, 'pnpm-workspace.yaml')
    const parsedSettings = readYaml(pnpmSettingsPath, workspaceRoot, errors)
    const pnpmSettings = isRecord(parsedSettings) ? parsedSettings : {}
    for (const [setting, requiredValue] of Object.entries(requiredPnpmSettings)) {
        if (pnpmSettings[setting] !== requiredValue) {
            errors.push(`pnpm-workspace.yaml: ${setting} must be ${JSON.stringify(requiredValue)}`)
        }
    }
    const releaseAgeExclusions = pnpmSettings.minimumReleaseAgeExclude ?? []
    if (
        !Array.isArray(releaseAgeExclusions) ||
        releaseAgeExclusions.some(selector =>
            typeof selector === 'string' ? !isExactReleaseAgeExclusion(selector) : true,
        )
    ) {
        errors.push('pnpm-workspace.yaml: minimumReleaseAgeExclude may contain exact versions only')
    }
    const trustExclusions = pnpmSettings.trustPolicyExclude
    if (
        Object.hasOwn(pnpmSettings, 'trustPolicyExclude') &&
        (!Array.isArray(trustExclusions) || trustExclusions.length !== 0)
    ) {
        errors.push('pnpm-workspace.yaml: trustPolicyExclude must be empty')
    }
    const peerRules = pnpmSettings.peerDependencyRules
    const ignoredMissingPeers = isRecord(peerRules) ? peerRules.ignoreMissing : undefined
    if (
        !Array.isArray(ignoredMissingPeers) ||
        ignoredMissingPeers.length !== 1 ||
        ignoredMissingPeers[0] !== 'electron-builder-squirrel-windows'
    ) {
        errors.push(
            'pnpm-workspace.yaml: peerDependencyRules.ignoreMissing must contain only electron-builder-squirrel-windows',
        )
    }
    const buildPolicy = pnpmSettings.allowBuilds
    if (
        !isRecord(buildPolicy) ||
        Object.keys(buildPolicy).length !== requiredBuildPolicy.size ||
        [...requiredBuildPolicy].some(([name, allowed]) => buildPolicy[name] !== allowed)
    ) {
        errors.push('pnpm-workspace.yaml: allowBuilds must match the reviewed install-script policy')
    }

    const unsupportedLockfiles = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'])
    for (const path of findFiles(workspaceRoot, path => unsupportedLockfiles.has(basename(path)))) {
        errors.push(`${relative(workspaceRoot, path)}: unsupported lockfile`)
    }

    for (const section of dependencySections) {
        for (const [name, specifier] of Object.entries(rootManifest[section] ?? {})) {
            if (!isExactDependencySpecifier(specifier)) {
                errors.push(`package.json: ${section}.${name} is not exact (${specifier})`)
            }
        }
    }

    const workflowFiles = findFiles(join(workspaceRoot, '.github', 'workflows'), path =>
        /\.ya?ml$/.test(path),
    )
    const actionFiles = findFiles(workspaceRoot, path => /^action\.ya?ml$/.test(basename(path)))
    const automationFiles = new Set([...workflowFiles, ...actionFiles])
    for (const path of automationFiles) {
        const document = readYaml(path, workspaceRoot, errors)
        for (const reference of collectActionReferences(document)) {
            if (typeof reference !== 'string' || !isPinnedActionReference(reference)) {
                errors.push(`${relative(workspaceRoot, path)}: action is not pinned (${String(reference)})`)
            }
        }
    }

    return errors
}

const scriptPath = fileURLToPath(import.meta.url)
if (resolve(process.argv[1] ?? '') === scriptPath) {
    const errors = verifyDependencyPolicy(resolve(dirname(scriptPath), '..'))
    if (errors.length) {
        console.error(errors.join('\n'))
        process.exitCode = 1
    } else {
        console.log('Dependency policy passed')
    }
}
