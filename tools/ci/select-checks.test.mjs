import assert from 'node:assert/strict'
import { test } from '@jest/globals'
import { selectChecks } from './select-checks.mjs'

const all = ['projects', 'database', 'dev-instance', 'production', 'renderer', 'installers']
const component = 'apps/maestro-renderer/src/app/library/library.component.ts'

test.each([
    [['docs/security.md', '.agents/skills/security-automation/SKILL.md'], []],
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
    [['apps/maestro-e2e/src/renderer/library/tracks.spec.ts'], ['projects', 'renderer']],
    [['apps/maestro-e2e/src/electron/library-import.spec.ts'], ['projects', 'production']],
    [['apps/maestro-e2e/src/fixtures/audio.fixture.ts'], ['projects', 'production', 'renderer']],
    [
        ['apps/maestro-electron/src/app/database/drizzle.schema.ts'],
        ['projects', 'dev-instance', 'production', 'database'],
    ],
    [['tools/security/sbom.mjs'], ['tools', 'installers']],
    [['.github/workflows/security.yml'], ['tools']],
    [['tools/dev-instance/cli.mjs'], ['tools', 'dev-instance', 'renderer']],
    [['tools/dev-instance/nx-electron-restart.test.mjs'], ['tools']],
    [['LICENSE.md'], all],
    [['pnpm-lock.yaml'], all],
    [['drizzle/0001_change.sql'], all],
    [['libs/maestro-core/src/index.ts'], all],
    [['docs/security.md', 'new-project/config.json'], all],
    [null, all],
])('selects PR checks for %j', (files, expected) => {
    assert.deepEqual(new Set(selectChecks(files, true).checks), new Set(expected))
})

test('main builds installers for application changes', () => {
    assert.ok(selectChecks([component], false).checks.includes('installers'))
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
])('runs the full renderer matrix for files %j and PR mode %s', (files, pullRequest) => {
    const { include } = selectChecks(files, pullRequest).renderer
    assert.deepEqual(
        new Set(include.filter(job => job.suite).map(job => job.os)),
        new Set(['ubuntu-latest', 'macos-latest', 'windows-latest']),
    )
})
