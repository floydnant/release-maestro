import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@jest/globals'
import { selectChecks } from './select-checks.mjs'

const all = ['projects', 'database', 'dev-instance', 'production', 'renderer', 'installers']
const component = 'apps/maestro-renderer/src/app/library/library.component.ts'
const portTest = 'apps/maestro-e2e/src/support/environment-port.test.ts'

test.each([
    [['docs/security.md', '.agents/skills/security-automation/SKILL.md'], []],
    [['.github/copilot-instructions.md'], []],
    [['.github/skills/code-review', 'skills-lock.json'], []],
    [
        [
            'libs/maestro-core/README.md',
            'apps/maestro-renderer/tools/README.md',
            'apps/maestro-renderer/src/app/shared/ui/README.md',
        ],
        [],
    ],
    [
        ['README.md', component],
        ['projects', 'production', 'renderer'],
    ],
    [['apps/maestro-renderer/src/app/library/library.component.spec.ts'], ['projects']],
    [['libs/maestro-core/src/utils/object.utils.spec.ts'], ['projects']],
    [['apps/metadata-engine/tests/protocol.rs'], ['projects']],
    [['fixtures/metadata/cases.json'], ['projects']],
    [['apps/metadata-engine/src/protocol.rs'], all],
    [['tools/fixtures/release.mjs'], ['tools']],
    [[portTest], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/src/renderer/scenario-runtime.test.ts'], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/jest.config.ts'], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/tsconfig.spec.json'], ['projects', 'typecheck-e2e']],
    [
        [portTest, 'apps/maestro-e2e/playwright.renderer.config.ts'],
        ['projects', 'renderer'],
    ],
    [
        [portTest, component],
        ['projects', 'production', 'renderer'],
    ],
    [
        [portTest, 'apps/maestro-e2e/src/electron/library-import.spec.ts'],
        ['projects', 'production'],
    ],
    [['apps/maestro-e2e/src/electron/example.test.ts'], ['projects', 'production']],
    [['apps/maestro-e2e/playwright.renderer.config.ts'], ['projects', 'renderer']],
    [['apps/maestro-e2e/src/support/environment-port.ts'], ['projects', 'renderer']],
    [['apps/maestro-renderer/proxy.conf.json'], ['projects', 'renderer']],
    [['apps/maestro-e2e/playwright.electron.production.config.ts'], ['projects', 'production']],
    [['apps/maestro-e2e/playwright.electron.config.ts'], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/src/support/prepare-electron.ts'], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/src/electron/debug-library-scan.spec.ts'], ['projects', 'typecheck-e2e']],
    [['apps/maestro-e2e/project.json'], ['projects', 'production', 'renderer']],
    [['apps/maestro-renderer/project.json'], all],
    [['apps/maestro-e2e/src/renderer/library/tracks.spec.ts'], ['projects', 'renderer']],
    [['apps/maestro-e2e/src/electron/library-import.spec.ts'], ['projects', 'production']],
    [['apps/maestro-e2e/src/fixtures/audio.fixture.ts'], ['projects', 'renderer']],
    [['apps/maestro-e2e/src/fixtures/cover-art.fixture.ts'], ['projects', 'renderer']],
    [['apps/maestro-e2e/src/fixtures/tagged-library.fixture.ts'], ['projects', 'production']],
    [['apps/maestro-e2e/src/fixtures/genres.fixture.ts'], ['projects', 'production', 'renderer']],
    [['fixtures/06-karasu-ktmp3.mp3'], ['projects', 'production', 'renderer']],
    [['apps/maestro-e2e/src/fixtures/new.fixture.ts'], ['projects', 'production', 'renderer']],
    [
        ['apps/maestro-electron/src/app/database/drizzle.schema.ts'],
        ['projects', 'dev-instance', 'production', 'database'],
    ],
    [['tools/security/sbom.mjs'], ['tools', 'installers']],
    [['tools/security/runtimes.mjs'], ['tools']],
    [['tools/security/exceptions.json'], ['tools']],
    [['tools/security/osv-scanner.toml'], ['tools']],
    [
        ['tools/security/exceptions.json', 'tools/security/sbom.mjs'],
        ['tools', 'installers'],
    ],
    [['.github/workflows/security.yml'], ['tools']],
    [['tools/dev-instance/cli.mjs'], ['tools', 'dev-instance', 'renderer']],
    [['tools/dev-instance/nx-electron-restart.test.mjs'], ['tools']],
    [['LICENSE.md'], all],
    [['pnpm-lock.yaml'], all],
    [['drizzle/0001_change.sql'], all],
    [['libs/maestro-core/src/index.ts'], all],
    [['libs/maestro-core/src/utils/environment-port.ts'], all],
    [['docs/security.md', 'new-project/config.json'], all],
    [null, all],
])('selects PR checks for %j', (files, expected) => {
    assert.deepEqual(new Set(selectChecks(files, true).checks), new Set(expected))
})

test('main builds installers for application changes', () => {
    assert.ok(selectChecks([component], false).checks.includes('installers'))
})

test('an unchanged serve target does not override a launcher change in the same PR', () => {
    const files = ['apps/maestro-renderer/project.json', 'tools/dev-instance/cli.mjs']
    const { renderer } = selectChecks(files, true, false)
    assert.equal(renderer.include.filter(job => job.suite).length, 3)
})

test('renderer project edits expand the browser matrix unless the serve target is unchanged', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ci-renderer-'))
    /** @param {...string} args */
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const project = 'apps/maestro-renderer/project.json'
    /**
     * @param {number | null} port
     * @param {boolean} optimization
     */
    const commit = (port, optimization) => {
        const targets = {
            serve: port ? { configurations: { e2e: { port } } } : undefined,
            build: { configurations: { production: { optimization } } },
        }
        writeFileSync(join(cwd, project), JSON.stringify({ targets }))
        git('add', project)
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
        return git('rev-parse', 'HEAD')
    }
    try {
        git('init', '-q')
        mkdirSync(join(cwd, 'apps/maestro-renderer'), { recursive: true })
        const base = commit(4201, false)
        for (const [port, suites] of [
            [4201, 1],
            [4202, 3],
            [null, 3],
        ]) {
            const output = join(cwd, commit(port, true))
            execFileSync(process.execPath, [fileURLToPath(new URL('./select-checks.mjs', import.meta.url))], {
                cwd,
                env: {
                    ...process.env,
                    BASE_SHA: base,
                    GITHUB_EVENT_NAME: 'pull_request',
                    GITHUB_OUTPUT: output,
                },
            })
            const [jobs, matrix] = readFileSync(output, 'utf8').trim().split('\n')
            assert.deepEqual(new Set(JSON.parse(jobs.slice('checks='.length))), new Set(all))
            /** @type {ReturnType<typeof selectChecks>['renderer']} */
            const { include } = JSON.parse(matrix.slice('renderer='.length))
            assert.equal(include.filter(job => job.suite).length, suites)
        }
    } finally {
        rmSync(cwd, { recursive: true, force: true })
    }
})

test.each([[['pnpm-lock.yaml']], [[component, 'tools/dev-instance/nx-electron-restart.test.mjs']]])(
    'ordinary PRs run the Linux renderer suite and exercise the Windows launcher for %j',
    files => {
        assert.deepEqual(selectChecks(files, true).renderer.include, [
            { os: 'ubuntu-latest', suite: true },
            { os: 'windows-latest', suite: false },
        ])
    },
)

test.each([
    [[component], false],
    [null, true],
    [['tools/dev-instance/core.mjs'], true],
    [['apps/maestro-e2e/playwright.renderer.config.ts'], true],
    [['apps/maestro-e2e/src/support/environment-port.ts'], true],
    [['libs/maestro-core/src/utils/environment-port.ts'], true],
    [['apps/maestro-e2e/project.json'], true],
    [['apps/maestro-renderer/project.json'], true],
    [['apps/maestro-renderer/proxy.conf.json'], true],
])('runs the full renderer matrix for files %j and PR mode %s', (files, pullRequest) => {
    const { include } = selectChecks(files, pullRequest).renderer
    assert.deepEqual(
        new Set(include.filter(job => job.suite).map(job => job.os)),
        new Set(['ubuntu-latest', 'macos-latest', 'windows-latest']),
    )
})
