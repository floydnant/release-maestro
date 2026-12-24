import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from '@jest/globals'
import { parse } from 'yaml'
import { remediationInputs } from '../fixtures/security-remediation.mjs'
import { nodeRuntimeFixture } from '../fixtures/node-runtime.mjs'
import { CommandExitError, remediate } from './remediate.mjs'

/** @param {string[]} packages */
const lockfile = packages =>
    `lockfileVersion: '9.0'\n\npackages:\n${packages.map(p => `  ${p}: {}\n`).join('')}`
const vulnerable = {
    'parser@1.0.0': 'GHSA-parser',
    'transitive@1.0.0': 'GHSA-transitive',
    'playwright-core@1.64.0-alpha-1789764292000': 'GHSA-playwright',
}
/** @type {string[]} */
const checkouts = []
afterEach(() => {
    for (const root of checkouts.splice(0)) rmSync(root, { recursive: true, force: true })
})

// A temporary checkout whose scanner reports a finding for each vulnerable lockfile entry.
// Groups run in name order. `update` maps lockfile entries that `pnpm update` replaces; `pnpm install` applies
// overrides. `failUpdate` and `failInstall` give pnpm errors. `failScans` lists the scans (counted from 1)
// that crash.
/** @param {{failScans?: number[]; failUpdate?: string; failInstall?: string; failRegistry?: boolean; runtimeUpdate?: boolean; failRuntime?: boolean; workspace?: string; packages?: string[]; update?: Record<string,string>}} [options] */
const checkout = ({
    failScans = [],
    failUpdate,
    failInstall,
    failRegistry = false,
    runtimeUpdate = false,
    failRuntime = false,
    workspace = 'minimumReleaseAge: 4320\n',
    packages = ['parser@1.0.0', 'playwright-core@1.64.0-alpha-1789764292000'],
    update = { 'parser@1.0.0': 'parser@1.1.0' },
} = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'maestro-remediate-'))
    checkouts.push(root)
    mkdirSync(join(root, 'dist/security'), { recursive: true })
    const runtime = nodeRuntimeFixture()
    runtime.schedule.v26.lts = '2026-10-10'
    runtime.releases = runtime.releases
        .filter(release => runtimeUpdate || ['v22.23.4', 'v24.22.1', 'v26.15.0'].includes(release.version))
        .map(release => ({ ...release, date: '2026-10-11' }))
    const files = {
        'package.json': JSON.stringify({ engines: { node: runtime.range } }, null, 4) + '\n',
        '.node-version': runtime.pin + '\n',
        'pnpm-workspace.yaml': workspace,
        'pnpm-lock.yaml': lockfile(packages),
    }
    for (const [path, contents] of Object.entries(files)) writeFileSync(join(root, path), contents)
    /** @param {Record<string,string>} replacements */
    const rewriteLock = replacements => {
        let lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
        for (const [from, to] of Object.entries(replacements)) lock = lock.replace(`${from}:`, `${to}:`)
        writeFileSync(join(root, 'pnpm-lock.yaml'), lock)
    }
    let scans = 0
    /** @type {import('./remediate.mjs').RunCommand} */
    const run = (command, args) => {
        if (command === process.execPath) {
            scans += 1
            if (failScans.includes(scans)) throw new Error('OSV scan failed: exit 2')
            const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
            const findings = Object.entries(vulnerable)
                .filter(([entry]) => lock.includes(`${entry}:`))
                .map(([entry, id]) => {
                    const at = entry.lastIndexOf('@')
                    const [name, version] = [entry.slice(0, at), entry.slice(at + 1)]
                    return { ecosystem: 'npm', name, version, id, status: 'blocked' }
                })
            writeFileSync(join(root, 'dist/security/findings.json'), JSON.stringify(findings))
        }
        if (command === 'pnpm' && args[0] === 'update') {
            rewriteLock(update)
            if (failUpdate) throw new CommandExitError(`pnpm failed (1): ${failUpdate}`)
        }
        if (command === 'pnpm' && args[0] === 'install') {
            if (failInstall) throw new CommandExitError(`pnpm failed (1): ${failInstall}`)
            const { overrides = {} } = parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
            rewriteLock(
                Object.fromEntries(
                    Object.entries(overrides).map(([from, to]) => [
                        from,
                        `${from.slice(0, from.lastIndexOf('@'))}@${to}`,
                    ]),
                ),
            )
        }
        return ''
    }
    const { advisories, registry, now } = remediationInputs()
    /** @param {string} url */
    const fetchJson = async url => {
        const { hostname, pathname } = new URL(url)
        if (hostname === 'nodejs.org' || hostname === 'raw.githubusercontent.com') {
            if (failRuntime) throw new Error('Node metadata unavailable')
            return hostname === 'nodejs.org' ? runtime.releases : runtime.schedule
        }
        if (hostname === 'registry.npmjs.org') {
            if (failRegistry) throw new Error('Request failed: 503')
            return registry
        }
        if (pathname.startsWith('/v1/vulns/')) return advisories[0]
        return { vulns: [] }
    }
    const report = () => readFileSync(join(root, 'dist/security/remediation-pr.md'), 'utf8')
    const assertInputsRestored = () => {
        for (const [path, contents] of Object.entries(files))
            assert.equal(readFileSync(join(root, path), 'utf8'), contents, path)
    }
    return { root, report, assertInputsRestored, options: { root, run, fetchJson, now, log: () => {} } }
}
const patchedWorkspace =
    'minimumReleaseAge: 4320\npatchedDependencies:\n    parser@1.0.0: patches/parser@1.0.0.patch\n    other@2.0.0: patches/other@2.0.0.patch\n'
const exceptionsFile = 'tools/security/exceptions.json'
const patchArtifacts = [
    exceptionsFile,
    'patches/parser@1.0.0.patch',
    'patches/other@2.0.0.patch',
    'tools/security-patches/parser.test.mjs',
    'tools/security-patches/other.test.mjs',
]
// Adds patch-bound allowances for parser@1.0.0 and other@2.0.0, with their patch files and tests.
/** @param {ReturnType<typeof checkout>} repository */
const withPatchArtifacts = repository => {
    /**
     * @param {string} name
     * @param {string} version
     */
    const allowance = (name, version) => ({
        ecosystem: 'npm',
        name,
        version,
        id: `GHSA-${name}`,
        patch: {
            path: `patches/${name}@${version}.patch`,
            tests: [`tools/security-patches/${name}.test.mjs`],
        },
    })
    for (const directory of ['patches', 'tools/security-patches', 'tools/security'])
        mkdirSync(join(repository.root, directory), { recursive: true })
    for (const file of patchArtifacts.slice(1)) writeFileSync(join(repository.root, file), file)
    writeFileSync(
        join(repository.root, exceptionsFile),
        JSON.stringify([allowance('parser', '1.0.0'), allowance('other', '2.0.0')]),
    )
    return repository
}
/** @param {Awaited<ReturnType<typeof remediate>>} report */
const byName = report => Object.fromEntries(report.packages.map(item => [item.name, item]))
const reportFiles = ['remediation.json', 'remediation-pr.md', 'findings.json', 'osv.json']

test.each([
    ['missing', null],
    ['invalid', 'invalid JSON'],
    ['non-array', '{}'],
    ['missing finding fields', '[{}]'],
    ...['ecosystem', 'name', 'version', 'id'].map(field => [
        `blank ${field}`,
        JSON.stringify([{ ...remediationInputs().findings[0], [field]: ' ' }]),
    ]),
])(
    'a scanner report that is %s includes the command stdout and stderr in the failure',
    async (_reportState, contents) => {
        const { root, options, assertInputsRestored } = checkout()
        writeFileSync(join(root, 'Makefile'), 'dependency-policy-check:\n')
        mkdirSync(join(root, 'tools/security'), { recursive: true })
        const writeReport =
            contents === null
                ? ''
                : `writeFileSync('dist/security/findings.json', ${JSON.stringify(contents)})`
        writeFileSync(
            join(root, 'tools/security/cli.mjs'),
            `import { writeFileSync } from 'node:fs'
${writeReport}
console.log('Scanner diagnostic on stdout')
console.error('Scanner connection failed on stderr')
process.exitCode = 1
`,
        )
        for (const args of [
            ['init', '--quiet'],
            ['add', '--', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.node-version'],
            [
                '-c',
                'user.name=Test',
                '-c',
                'user.email=test@example.com',
                '-c',
                'commit.gpgSign=false',
                'commit',
                '--quiet',
                '-m',
                'fixture',
            ],
        ]) {
            const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
            assert.equal(result.status, 0, result.stderr)
        }

        await assert.rejects(remediate('apply', { ...options, run: undefined }), error => {
            assert(error instanceof Error)
            assert.match(error.message, /Scanner diagnostic on stdout/)
            assert(error instanceof Error)
            assert.match(error.message, /Scanner connection failed on stderr/)
            return true
        })
        assertInputsRestored()
    },
)

test.each(['preflight', 'baseline'])(
    'a %s failure cannot leave reports from an earlier successful run',
    async failure => {
        const { root, options } = checkout({ failScans: failure === 'baseline' ? [1] : [] })
        for (const file of reportFiles)
            writeFileSync(join(root, 'dist/security', file), 'Old report describing verified fixes')
        const run = options.run
        options.run = (command, ...args) => {
            if (failure === 'preflight' && command === 'make') throw new Error('Preflight failed')
            return run(command, ...args)
        }

        await assert.rejects(remediate('apply', options), /Preflight failed|OSV scan failed/)
        for (const file of reportFiles) assert(!existsSync(join(root, 'dist/security', file)), file)
    },
)

test('an installed prerelease stays unresolved without blocking a stable fix or its reports', async () => {
    const { options, report } = checkout()
    const packages = byName(await remediate('apply', options))
    assert.equal(packages.parser.status, 'fixed')
    assert('ids' in packages.parser)
    assert.deepEqual(packages.parser.resolvedVersions, ['1.1.0'])
    assert.equal(packages['playwright-core'].status, 'unresolved')
    assert.match(packages['playwright-core'].reason ?? '', /prerelease 1\.64\.0-alpha/)
    assert.match(report(), /playwright-core/)
})

test('a final scanner failure restores every dependency input after an applied fix', async () => {
    // Scans: initial, after the update, then the final verification.
    const { root, assertInputsRestored, options } = checkout({ failScans: [3] })
    await assert.rejects(remediate('apply', options), /OSV scan failed.*restored/)
    assertInputsRestored()
    for (const file of reportFiles) assert(!existsSync(join(root, 'dist/security', file)), file)
})

test('a final scanner startup failure cannot reuse the previous clean report', async () => {
    const { root, options, assertInputsRestored } = checkout({ packages: ['parser@1.0.0'] })
    const run = options.run
    let scans = 0
    options.run = (command, ...args) => {
        // The CLI can exit 1 during module loading, before it creates or clears its report.
        if (command === process.execPath && ++scans === 3) return 'Scanner startup failed'
        return run(command, ...args)
    }
    await assert.rejects(remediate('apply', options), /Scanner startup failed.*restored/)
    assertInputsRestored()
    for (const file of reportFiles) assert(!existsSync(join(root, 'dist/security', file)), file)
})

test.each(['remediation.json', 'remediation-pr.md'])(
    'a %s write failure restores every dependency input after a verified override',
    async filename => {
        const { root, assertInputsRestored, options } = checkout({ update: {} })
        const run = options.run
        options.run = (command, args, ...rest) => {
            const output = run(command, args, ...rest)
            // Obstruct report writing after the override changes the inputs. Cleanup can unlink this
            // junction without touching its target, including on Windows.
            if (command === 'pnpm' && args[0] === 'install')
                symlinkSync(root, join(root, 'dist/security', filename), 'junction')
            return output
        }
        await assert.rejects(remediate('apply', options), { code: 'EISDIR' })
        assertInputsRestored()
        for (const file of reportFiles) assert(!existsSync(join(root, 'dist/security', file)), file)

        options.run = run
        assert.equal(byName(await remediate('apply', options)).parser.status, 'fixed')
    },
)

test('an update to a version the planner did not vet falls back to the vetted override', async () => {
    const { options } = checkout({ update: { 'parser@1.0.0': 'parser@1.3.0' } })
    const { parser } = byName(await remediate('apply', options))
    assert('ids' in parser)
    assert.equal(parser.method, 'scoped override')
    assert.deepEqual(parser.resolvedVersions, ['1.1.0'])
})

test.each([
    ['lockfile update', {}],
    ['scoped override', { update: { 'parser@1.0.0': 'parser@1.3.0' } }],
    ['scoped override', { update: {} }],
])(
    'a %s fix removes the local patch, its tests and allowance for the replaced version',
    async (method, fixture) => {
        const { root, options, report } = withPatchArtifacts(
            checkout({ ...fixture, workspace: patchedWorkspace }),
        )
        const result = await remediate('apply', options)
        const { parser } = byName(result)
        assert('ids' in parser)
        assert.equal(parser.method, method)
        assert.deepEqual(parser.removedPatches, ['parser@1.0.0'])
        const workspace = parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
        assert.deepEqual(workspace.patchedDependencies, { 'other@2.0.0': 'patches/other@2.0.0.patch' })
        assert.deepEqual(result.removedAllowances, ['parser@1.0.0 GHSA-parser'])
        assert.deepEqual(result.removedFiles, [
            'patches/parser@1.0.0.patch',
            'tools/security-patches/parser.test.mjs',
        ])
        assert(result.removedFiles)
        for (const file of result.removedFiles) assert(!existsSync(join(root, file)), file)
        for (const file of ['patches/other@2.0.0.patch', 'tools/security-patches/other.test.mjs'])
            assert(existsSync(join(root, file)), file)
        assert.deepEqual(
            JSON.parse(readFileSync(join(root, exceptionsFile), 'utf8')).map(
                /** @param {{name: string}} item */ item => item.name,
            ),
            ['other'],
        )
        assert.match(report(), /Unregistered local patches: parser@1\.0\.0/)
        assert.match(report(), /- `tools\/security-patches\/parser\.test\.mjs`/)
    },
)

test('a replaced patch without an allowance removes only its patch file', async () => {
    const { root, options } = checkout({ workspace: patchedWorkspace })
    mkdirSync(join(root, 'patches'))
    for (const file of ['patches/parser@1.0.0.patch', 'patches/other@2.0.0.patch'])
        writeFileSync(join(root, file), file)
    const result = await remediate('apply', options)
    assert.deepEqual(result.removedAllowances, [])
    assert.deepEqual(result.removedFiles, ['patches/parser@1.0.0.patch'])
    assert(existsSync(join(root, 'patches/other@2.0.0.patch')))
})

test('a failed final scan restores the removed allowance, patch file and tests', async () => {
    const { root, options } = withPatchArtifacts(checkout({ workspace: patchedWorkspace, failScans: [3] }))
    const before = Object.fromEntries(
        patchArtifacts.map(file => [file, readFileSync(join(root, file), 'utf8')]),
    )
    await assert.rejects(remediate('apply', options), /restored/)
    for (const [file, contents] of Object.entries(before))
        assert.equal(readFileSync(join(root, file), 'utf8'), contents, file)
})

test('a finding that an earlier fix already removed is not attempted again', async () => {
    const { options } = checkout({
        packages: ['parser@1.0.0', 'transitive@1.0.0'],
        update: { 'parser@1.0.0': 'parser@1.1.0', 'transitive@1.0.0': 'transitive@1.1.0' },
    })
    const { transitive } = byName(await remediate('apply', options))
    assert.equal(transitive.status, 'fixed')
    assert('ids' in transitive)
    assert.equal(transitive.method, 'earlier fix in this run')
})

const advisory = { id: 'GHSA-example', modified: '2026-10-10T00:00:00Z' }

test.each([
    { response: [] },
    { response: { error: 'unavailable' } },
    { response: { error: 'failed', vulns: [] } },
    { response: { vulns: [{ ...advisory, withdrawn: 'false' }] } },
])('a malformed OSV query response cannot mark a candidate safe: $response', async ({ response }) => {
    const { options, assertInputsRestored } = checkout()
    const fetchJson = options.fetchJson
    const report = await remediate('apply', {
        ...options,
        fetchJson: url => (url.endsWith('/v1/query') ? Promise.resolve(response) : fetchJson(url)),
    })
    const { parser } = byName(report)
    assert.equal(parser.status, 'failed')
    assert.match(parser.reason ?? '', /Invalid OSV response/)
    assertInputsRestored()
})

test.each([
    { response: {}, expected: 'planned' },
    { response: { vulns: [advisory] }, expected: 'unresolved' },
    { response: { vulns: [{ ...advisory, withdrawn: '2026-10-13T00:00:00Z' }] }, expected: 'unresolved' },
    { response: { vulns: [{ ...advisory, withdrawn: '2026-10-09T12:00:00.123Z' }] }, expected: 'planned' },
])('OSV query result $response leaves the candidate $expected', async ({ response, expected }) => {
    const { options } = checkout()
    const { parser } = byName(
        await remediate('plan', {
            ...options,
            fetchJson: url =>
                url.endsWith('/v1/query') ? Promise.resolve(response) : options.fetchJson(url),
        }),
    )
    assert.equal(parser.status, expected)
})

test.each([
    { response: { error: 'unavailable' }, expected: 'failed' },
    { response: { ...advisory, id: 'GHSA-other' }, expected: 'failed' },
    { response: { ...advisory, id: 'GHSA-parser' }, expected: 'unresolved' },
])('OSV advisory lookup $response leaves the package $expected', async ({ response, expected }) => {
    const { options, assertInputsRestored } = checkout()
    const { parser } = byName(
        await remediate('apply', {
            ...options,
            fetchJson: url =>
                url.includes('/v1/vulns/') ? Promise.resolve(response) : options.fetchJson(url),
        }),
    )
    assert.equal(parser.status, expected)
    assertInputsRestored()
})

test('Dependabot coverage requires a readable package index in the proposed lockfile', async () => {
    const { root, options } = checkout()
    const prs = join(root, 'dependabot-prs.json')
    writeFileSync(prs, JSON.stringify([{ headRefOid: 'head', url: 'https://example.com/pr' }]))
    const previous = process.env.SECURITY_DEPENDABOT_PRS
    process.env.SECURITY_DEPENDABOT_PRS = prs
    /** @param {string} lock */
    const plan = lock =>
        remediate('plan', {
            ...options,
            run: (command, args, settings) => {
                if (command !== 'gh') return options.run(command, args, settings)
                return args.at(-1)?.includes('/compare/') ? '{"status":"ahead"}' : lock
            },
        })
    try {
        for (const invalid of ['', 'packages: []', 'packages: null', 'importers: {}']) {
            await assert.rejects(plan(invalid), /Invalid pnpm lockfile/)
        }
        const removed = await plan(lockfile(['other@1.2.3']))
        assert.equal(byName(removed).parser.status, 'covered')
        const retained = await plan(`${lockfile(['other@1.2.3'])}\n---\n${lockfile(['parser@1.0.0'])}`)
        assert.equal(byName(retained).parser.status, 'planned')
    } finally {
        if (previous === undefined) delete process.env.SECURITY_DEPENDABOT_PRS
        else process.env.SECURITY_DEPENDABOT_PRS = previous
    }
})

test('an unclassified pnpm failure stops the attempt and keeps its diagnostic', async () => {
    const { options, assertInputsRestored } = checkout()
    const run = options.run
    options.run = (command, args, settings) => {
        if (command === 'pnpm') throw 'package manager unavailable'
        return run(command, args, settings)
    }
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'failed')
    assert.equal(parser.reason, 'package manager unavailable')
    assertInputsRestored()
})

test('a failed lookup is reported as a failure, not a missing fix', async () => {
    const { options, report } = checkout({ failRegistry: true })
    const { parser } = byName(await remediate('plan', options))
    assert.equal(parser.status, 'failed')
    assert.match(report(), /## Unresolved findings\n\n- `parser`: Request failed: 503/)
})

test('an update to another eligible version than the target falls back to the vetted override', async () => {
    // 1.1.1 is eligible, but only the 1.1.0 target passed the per-version OSV check.
    const { options } = checkout({ update: { 'parser@1.0.0': 'parser@1.1.1' } })
    const { parser } = byName(await remediate('apply', options))
    assert('ids' in parser)
    assert.equal(parser.method, 'scoped override')
    assert.deepEqual(parser.resolvedVersions, ['1.1.0'])
})

test.each([
    ['pnpm', 'spawnSync pnpm ENOENT'],
    ['pnpm', 'pnpm terminated by SIGTERM'],
    ['make', 'make terminated by SIGTERM'],
])('an execution failure in %s stops the attempt (%s)', async (tool, message) => {
    const { options, assertInputsRestored } = checkout({ packages: ['parser@1.0.0'] })
    const run = options.run
    let attempts = 0
    options.run = (command, ...args) => {
        if (command === 'pnpm') attempts++
        if (command === tool && attempts) throw new Error(message)
        return run(command, ...args)
    }

    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'failed')
    assert.equal(parser.reason, message)
    assert.equal(attempts, 1)
    assertInputsRestored()
})

test('a pnpm network error during an attempt fails the package so the publisher keeps the branch', async () => {
    const { assertInputsRestored, options } = checkout({ update: {}, failInstall: 'ERR_PNPM_FETCH_503' })
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'failed')
    assert.match(parser.reason ?? '', /ERR_PNPM_FETCH_503/)
    assertInputsRestored()
})

test('a scanner crash during an attempt fails the package instead of rejecting the candidate', async () => {
    // One scanner crash must stop the attempt even when a fallback scan would succeed.
    const { assertInputsRestored, options } = checkout({ failScans: [2] })
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'failed')
    assert.match(parser.reason ?? '', /OSV scan failed/)
    assertInputsRestored()
})

test('a targeted update network error fails the package without attempting an override', async () => {
    const { assertInputsRestored, options } = checkout({ failUpdate: 'ERR_PNPM_FETCH_503' })
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'failed')
    assert.match(parser.reason ?? '', /ERR_PNPM_FETCH_503/)
    assertInputsRestored()
})

test('a targeted update policy refusal can still use a verified override', async () => {
    const { options } = checkout({ failUpdate: 'ERR_PNPM_TRUST_DOWNGRADE' })
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'fixed')
    assert('ids' in parser)
    assert.equal(parser.method, 'scoped override')
    assert.deepEqual(parser.resolvedVersions, ['1.1.0'])
})

test('a pnpm policy refusal rejects the candidate and leaves the package unresolved', async () => {
    const { options } = checkout({ update: {}, failInstall: 'ERR_PNPM_TRUST_DOWNGRADE' })
    const { parser } = byName(await remediate('apply', options))
    assert.equal(parser.status, 'unresolved')
    assert.match(parser.reason ?? '', /ERR_PNPM_TRUST_DOWNGRADE/)
})

test('a missing minimum release age stops the run before any package is attempted', async () => {
    const { options } = checkout({ workspace: 'overrides: {}\n' })
    await assert.rejects(remediate('plan', options), /minimumReleaseAge/)
})

test('one apply run combines npm fixes and runtime changes in the existing report', async () => {
    const { root, options, report } = checkout({ runtimeUpdate: true })
    const result = byName(await remediate('apply', options))
    assert.equal(result.parser.status, 'fixed')
    assert.equal(result['Node.js 24'].status, 'fixed')
    assert.equal(readFileSync(join(root, '.node-version'), 'utf8'), '24.23.0\n')
    assert.match(report(), /parser/)
    assert.match(report(), /Node.js 24.*24.23.0/)
    const retry = byName(await remediate('apply', options))
    assert.equal(retry['Node.js 24'].status, 'current')
})

test('combined preview leaves npm and runtime inputs unchanged', async () => {
    const { options, assertInputsRestored } = checkout({ runtimeUpdate: true })
    const result = byName(await remediate('plan', options))
    assert.equal(result.parser.status, 'planned')
    assert.equal(result['Node.js 24'].status, 'planned')
    assertInputsRestored()
})

test('runtime lookup failure preserves npm fixes and records an unknown outcome', async () => {
    const { root, options, report } = checkout({ failRuntime: true })
    const result = byName(await remediate('apply', options))
    assert.equal(result.parser.status, 'fixed')
    assert.equal(result['Node.js runtime'].status, 'failed')
    assert.match(report(), /Node.js runtime.*Node metadata unavailable/)
    assert.doesNotMatch(report(), /applies.*Node.js LTS security releases/)
    assert.equal(readFileSync(join(root, '.node-version'), 'utf8'), '24.22.1\n')
})

test('report failure rolls back npm fixes and a changed runtime pin together', async () => {
    const { root, options, assertInputsRestored } = checkout({ runtimeUpdate: true })
    const run = options.run
    options.run = (command, args, ...rest) => {
        const output = run(command, args, ...rest)
        if (command === 'make' && readFileSync(join(root, '.node-version'), 'utf8') === '24.23.0\n')
            symlinkSync(root, join(root, 'dist/security/remediation.json'), 'junction')
        return output
    }
    await assert.rejects(remediate('apply', options), { code: 'EISDIR' })
    assertInputsRestored()
})

test('a pin-only repair reports the actual runtime change instead of identical minimums', async () => {
    const { root, options, report } = checkout({ runtimeUpdate: true })
    writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ engines: { node: '>= 22.24.0 < 23 || >= 24.23.0 < 25 || >= 26.15.0 < 27' } }),
    )
    await remediate('apply', options)
    assert.match(report(), /Node.js 24 runtime pin: 24.22.1 → \[24.23.0\]/)
    assert.doesNotMatch(report(), /24.23.0 → \[24.23.0\]/)
})
