import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'

const all = ['projects', 'database', 'dev-instance', 'production', 'renderer', 'installers']

// Each entry narrows the checks for known inputs. New directories and shared build inputs get all checks.
function checksForPath(path, pullRequest) {
    const matches = pattern => posix.matchesGlob(path, pattern)
    if (
        matches('{docs,.agents,.claude/skills,.codex/skills}/**') ||
        matches('{AGENTS,CLAUDE,README,CONTEXT-MAP,CHANGELOG}.md') ||
        matches('{libs/*,apps/maestro-renderer/tools}/README.md') ||
        matches('{apps/maestro-e2e,apps/maestro-renderer/src/app,fixtures}/**/README.md') ||
        path === '.github/pull_request_template.md'
    ) {
        return []
    }

    if (matches('apps/maestro-e2e/src/renderer/**')) return ['projects', 'renderer']
    if (matches('apps/maestro-e2e/src/electron/**')) return ['projects', 'production']
    if (matches('apps/maestro-e2e/**') || matches('fixtures/**'))
        return ['projects', 'production', 'renderer']
    if (matches('apps/{maestro-electron,maestro-renderer}/src/**/*.spec.ts')) return ['projects']
    if (matches('tools/**/*.test.mjs')) return ['tools']
    if (matches('tools/dev-instance/**')) return ['tools', 'dev-instance', 'renderer']
    if (matches('.github/workflows/{pr-title,release-please,security,security-*}.yml')) return ['tools']
    if (matches('tools/security/{health,remediate,remediation,publish-remediation}.mjs')) return ['tools']
    if (
        matches('tools/{release.mjs,packaging/**,security/**}') ||
        matches('.github/workflows/{build,release}.yml')
    ) {
        return ['tools', 'installers']
    }
    if (matches('libs/eslint-plugin-design-system/**')) return ['projects']

    // Packaged Electron tests exercise the application on each OS. Main also produces its installers.
    const installers = pullRequest ? [] : ['installers']
    if (
        matches('apps/maestro-renderer/src/{app,styles}/**') ||
        path === 'apps/maestro-renderer/src/styles.css'
    ) {
        return ['projects', 'production', 'renderer', ...installers]
    }
    if (matches('apps/maestro-electron/src/app/**') || path === 'apps/maestro-electron/src/main.ts') {
        const database = matches('apps/maestro-electron/src/app/database/**') ? ['database'] : []
        return ['projects', 'dev-instance', 'production', ...database, ...installers]
    }
    return all
}

function changedFiles(base) {
    if (!base) return null
    try {
        // A rename out of a directory must select checks for the deleted path as well.
        const diff = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'], {
            encoding: 'utf8',
        })
        return diff.split('\0').filter(Boolean)
    } catch {
        console.warn('Cannot compare the checkout with its base. Running all checks.')
        return null
    }
}

export function selectChecks(files, pullRequest) {
    const checks =
        files === null ? all : [...new Set(files.flatMap(path => checksForPath(path, pullRequest)))]
    const fullRenderer =
        !pullRequest ||
        files === null ||
        files.some(
            path =>
                !path.endsWith('.test.mjs') &&
                posix.matchesGlob(
                    path,
                    '{tools/dev-instance/**,apps/maestro-e2e/{project.json,playwright.renderer.config.ts}}',
                ),
        )
    const include = [
        { os: 'ubuntu-latest', suite: true },
        { os: 'windows-latest', suite: fullRenderer },
    ]
    if (fullRenderer) include.push({ os: 'macos-latest', suite: true })
    return { checks, renderer: { include } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const selected = selectChecks(
        changedFiles(process.env.BASE_SHA),
        process.env.GITHUB_EVENT_NAME === 'pull_request',
    )
    for (const [name, value] of Object.entries(selected)) {
        const output = `${name}=${JSON.stringify(value)}`
        console.log(output)
        appendFileSync(process.env.GITHUB_OUTPUT, output + '\n')
    }
}
