import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const installerNames = {
    linux: ['Release-Maestro-Linux-x86_64.AppImage'],
    macos: ['Release-Maestro-macOS-universal.dmg', 'Release-Maestro-macOS-universal.zip'],
    windows: ['Release-Maestro-Windows-x64.exe'],
}

/**
 * @param {unknown} tag
 * @returns {asserts tag is string}
 */
function assertReleaseTag(tag) {
    if (typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
        throw new Error('Expected a stable release tag such as v0.1.0')
    }
}

/** @param {unknown} tag */
export function releaseVersion(tag) {
    assertReleaseTag(tag)
    return tag.slice(1)
}

/**
 * @param {unknown} tag
 * @param {unknown} version
 */
export function verifyVersion(tag, version) {
    const expected = releaseVersion(tag)
    if (version !== expected) throw new Error(`Release ${tag} does not match package.json version ${version}`)
}

/**
 * @param {unknown} tag
 * @param {unknown} release
 */
export function verifyPublishedRelease(tag, release) {
    releaseVersion(tag)
    if (
        release === null ||
        typeof release !== 'object' ||
        !('tagName' in release) ||
        release.tagName !== tag ||
        !('isDraft' in release) ||
        release.isDraft !== false ||
        !('isPrerelease' in release) ||
        release.isPrerelease !== false
    ) {
        throw new Error(`Expected an existing published stable release for ${tag}`)
    }
}

/**
 * @param {string} directory
 * @param {string | undefined} platform
 */
export function collectAssets(directory, platform) {
    if (platform !== 'all' && platform !== 'linux' && platform !== 'macos' && platform !== 'windows') {
        throw new Error(`Unknown release platform: ${platform}`)
    }
    const expected = platform === 'all' ? Object.values(installerNames).flat() : installerNames[platform]
    const files = readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
    const installers = files.filter(
        name =>
            expected.includes(name) ||
            ((platform === 'macos' || platform === 'all') &&
                /^Release-Maestro-macOS-(?:arm64|x64)\.(?:dmg|zip)$/.test(name)),
    )
    for (const name of [...expected, ...installers]) {
        if (!files.includes(name) || statSync(join(directory, name)).size === 0) {
            throw new Error(`Missing or empty installer: ${name}`)
        }
    }
    // Keep updater metadata and blockmaps with the installers, without uploading unpacked apps.
    return files
        .filter(
            name =>
                installers.includes(name) ||
                installers.some(installer => name === `${installer}.blockmap`) ||
                /^latest(?:-mac|-linux)?\.yml$/.test(name),
        )
        .sort()
        .map(name => join(directory, name))
}

/** @typedef {(command: string, args: string[]) => string} ReleaseCommand */

/** @type {ReleaseCommand} */
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()

/**
 * @param {string | undefined} tag
 * @param {string} repository
 * @param {ReleaseCommand} [command]
 */
export function resolveRelease(tag, repository, command = run) {
    assertReleaseTag(tag)
    const release = JSON.parse(
        command('gh', [
            'release',
            'view',
            tag,
            '--repo',
            repository,
            '--json',
            'tagName,isDraft,isPrerelease',
        ]),
    )
    verifyPublishedRelease(tag, release)
    command('git', ['fetch', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`])
    const sha = command('git', ['rev-parse', `${tag}^{commit}`])
    command('git', ['merge-base', '--is-ancestor', sha, 'origin/main'])
    const manifest = JSON.parse(command('git', ['show', `${sha}:package.json`]))
    verifyVersion(tag, manifest.version)
    return { tag, sha }
}

/**
 * @param {string} tag
 * @param {string} repository
 * @param {string} directory
 * @param {unknown} version
 * @param {ReleaseCommand} [command]
 */
export function uploadRelease(tag, repository, directory, version, command = run) {
    verifyVersion(tag, version)
    const release = JSON.parse(
        command('gh', [
            'release',
            'view',
            tag,
            '--repo',
            repository,
            '--json',
            'tagName,isDraft,isPrerelease',
        ]),
    )
    verifyPublishedRelease(tag, release)
    const files = collectAssets(directory, 'all')
    command('gh', ['release', 'upload', tag, ...files, '--repo', repository, '--clobber'])
}

/**
 * @param {string} name
 */
function requiredEnvironment(name) {
    const value = process.env[name]
    if (!value) throw new Error(`${name} is required`)
    return value
}

function main() {
    const [operation] = process.argv.slice(2)
    const tag = process.env.RELEASE_TAG
    const directory = join(process.env.RUNNER_TEMP ?? '.', 'release-assets')
    switch (operation) {
        case 'resolve': {
            const output = requiredEnvironment('GITHUB_OUTPUT')
            const release = resolveRelease(tag, requiredEnvironment('GITHUB_REPOSITORY'))
            appendFileSync(output, `tag=${release.tag}\nsha=${release.sha}\n`)
            break
        }
        case 'verify':
            verifyVersion(tag, JSON.parse(readFileSync('package.json', 'utf8')).version)
            break
        case 'stage': {
            const files = collectAssets('dist/executables', process.env.RELEASE_PLATFORM)
            rmSync(directory, { force: true, recursive: true })
            mkdirSync(directory, { recursive: true })
            for (const file of files) copyFileSync(file, join(directory, basename(file)))
            break
        }
        case 'upload':
            uploadRelease(
                requiredEnvironment('RELEASE_TAG'),
                requiredEnvironment('GITHUB_REPOSITORY'),
                directory,
                JSON.parse(readFileSync('package.json', 'utf8')).version,
            )
            break
        default:
            throw new Error('Usage: node tools/release.mjs resolve|verify|stage|upload')
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
