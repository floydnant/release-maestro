import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const all = ['projects', 'database', 'dev-instance', 'production', 'renderer', 'installers']
const rendererProject = 'apps/maestro-renderer/project.json'

// The renderer project also owns production build settings unrelated to the test server.
/** @param {string | undefined} base */
function rendererServeChanged(base) {
    if (!base) return true
    /**
     * @param {string} ref
     * @returns {unknown}
     */
    const serve = ref => {
        const source = execFileSync('git', ['show', `${ref}:${rendererProject}`], { encoding: 'utf8' })
        return JSON.parse(source).targets.serve
    }
    try {
        const current = serve('HEAD')
        return !current || !isDeepStrictEqual(serve(base), current)
    } catch {
        console.warn('Cannot compare the renderer serve target. Running the full browser suite.')
        return true
    }
}

// Each entry narrows the checks for known inputs. New directories and shared build inputs get all checks.
/**
 * @param {string} path
 * @param {boolean} pullRequest
 */
function checksForPath(path, pullRequest) {
    /** @param {string} pattern */
    const matches = pattern => posix.matchesGlob(path, pattern)
    if (
        matches('{docs,.agents,.claude/skills,.codex/skills,.github/skills}/**') ||
        path === 'skills-lock.json' ||
        matches('{AGENTS,CLAUDE,README,CONTEXT-MAP,CHANGELOG}.md') ||
        matches('{libs/*,apps/maestro-renderer/tools}/README.md') ||
        matches('{apps/maestro-e2e,apps/maestro-renderer/src/app,fixtures}/**/README.md') ||
        matches('.github/{copilot-instructions,pull_request_template}.md')
    ) {
        return []
    }

    // Renderer Playwright ignores Jest tests. Electron Playwright can also collect *.test.ts.
    // CI does not launch development Electron or run its debug-only spec.
    if (
        matches('apps/maestro-e2e/src/{renderer,support}/**/*.test.ts') ||
        matches('apps/maestro-e2e/{jest.config.ts,tsconfig.spec.json,playwright.electron.config.ts}') ||
        path === 'apps/maestro-e2e/src/support/prepare-electron.ts' ||
        path === 'apps/maestro-e2e/src/electron/debug-library-scan.spec.ts'
    ) {
        return ['projects', 'typecheck-e2e']
    }
    if (path === 'libs/maestro-core/src/utils/environment-port.ts') return [...all, 'renderer-all']
    if (path === 'apps/maestro-e2e/project.json') return ['projects', 'production', 'renderer-all']
    if (
        matches('apps/maestro-e2e/{playwright.renderer.config.ts,src/support/environment-port.ts}') ||
        path === 'apps/maestro-renderer/proxy.conf.json'
    ) {
        return ['projects', 'renderer-all']
    }
    if (
        matches('apps/maestro-e2e/src/renderer/**') ||
        matches('apps/maestro-e2e/src/fixtures/{audio,cover-art}.fixture.ts')
    ) {
        return ['projects', 'renderer']
    }
    if (
        matches('apps/maestro-e2e/{src/electron/**,playwright.electron.production.config.ts}') ||
        path === 'apps/maestro-e2e/src/fixtures/tagged-library.fixture.ts'
    ) {
        return ['projects', 'production']
    }
    if (matches('{apps/metadata-engine/tests,fixtures/metadata}/**')) return ['projects']
    if (matches('apps/maestro-e2e/**') || matches('fixtures/**')) {
        return ['projects', 'production', 'renderer']
    }
    if (matches('{apps/maestro-electron,apps/maestro-renderer,libs/maestro-core}/src/**/*.spec.ts')) {
        return ['projects']
    }
    if (matches('tools/**/*.test.mjs') || matches('tools/fixtures/**')) return ['tools']
    if (matches('tools/dev-instance/**')) return ['tools', 'dev-instance', 'renderer-all']
    if (matches('.github/workflows/{pr-title,release-please,security,security-*}.yml')) return ['tools']
    if (
        matches('tools/security/{health,remediate,remediation,publish-remediation,runtimes}.mjs') ||
        matches('tools/security/{exceptions.json,osv-scanner.toml}')
    ) {
        return ['tools']
    }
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

/** @param {string | undefined} base */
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

/**
 * @param {string[] | null} files
 * @param {boolean} pullRequest
 * @param {boolean} [serveChanged]
 */
export function selectChecks(files, pullRequest, serveChanged = files?.includes(rendererProject)) {
    const checks = new Set(files === null ? all : files.flatMap(path => checksForPath(path, pullRequest)))
    const launcherChanged = checks.delete('renderer-all')
    if (launcherChanged) checks.add('renderer')
    // Both Playwright targets already depend on the E2E type check.
    if (checks.has('renderer') || checks.has('production')) checks.delete('typecheck-e2e')

    const fullRenderer = !pullRequest || files === null || launcherChanged || serveChanged
    const include = [
        { os: 'ubuntu-latest', suite: true },
        { os: 'windows-latest', suite: fullRenderer },
    ]
    if (fullRenderer) include.push({ os: 'macos-latest', suite: true })
    return { checks: [...checks], renderer: { include } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const base = process.env.BASE_SHA
    const files = changedFiles(base)
    const serveChanged = files?.includes(rendererProject) && rendererServeChanged(base)
    const selected = selectChecks(files, process.env.GITHUB_EVENT_NAME === 'pull_request', serveChanged)
    const outputFile = process.env.GITHUB_OUTPUT
    if (!outputFile) throw new Error('GITHUB_OUTPUT is required to publish the selected checks')
    for (const [name, value] of Object.entries(selected)) {
        const output = `${name}=${JSON.stringify(value)}`
        console.log(output)
        appendFileSync(outputFile, output + '\n')
    }
}
