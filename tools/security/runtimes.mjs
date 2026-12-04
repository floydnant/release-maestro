import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseAllDocuments } from 'yaml'
import { lockVersions } from './remediation.mjs'

// Inventories the browser engines that locked npm packages bundle or download, and compares them with
// upstream releases. The inventory describes package declarations, not shipped binaries, and
// freshness is a review signal, not a CVE verdict.
//
// Each report entry is one browser declared by one locked package version:
//   { package, packageVersion, browser, browserVersion, node?, status, reason, latest...Version }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const sources = {
    electron: 'https://releases.electronjs.org/releases.json',
    chrome: 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json',
    chromeHistory:
        'https://versionhistory.googleapis.com/v1/chrome/platforms/all/channels/stable/versions/all/releases?pageSize=1000',
}
const runtimePackages = ['electron', 'playwright-core', 'puppeteer-core']
const requiredRuntimePackages = new Set(['electron', 'playwright-core'])
const supportedElectronMajorCount = 3
const hour = 60 * 60 * 1000
const updateGrace = 7 * 24 * hour // Upstream freshness deadline; npm quarantine has its own clock.
const maxChromeFeedAge = 48 * hour
const maxChromeFeedClockSkew = hour

// Versions

const parseVersion = value => {
    if (typeof value !== 'string' || !/^\d+(\.\d+){2,3}$/.test(value))
        throw new Error(`Invalid runtime version: ${value}`)
    return value.split('.').map(Number)
}
const majorOf = version => parseVersion(version)[0]
export const compareVersions = (left, right) => {
    const a = parseVersion(left)
    const b = parseVersion(right)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const difference = (a[i] ?? 0) - (b[i] ?? 0)
        if (difference) return Math.sign(difference)
    }
    return 0
}

// Upstream releases

const parseElectronReleases = feed => {
    if (!Array.isArray(feed)) throw new Error('Invalid Electron release feed')
    const stable = feed.filter(release => /^\d+\.\d+\.\d+$/.test(release.version))
    if (!stable.length) throw new Error('Empty Electron stable release feed')
    return stable
}

const parseChromeStable = (feed, now) => {
    const version = feed.channels?.Stable?.version
    parseVersion(version)
    const age = now - new Date(feed.timestamp)
    if (!Number.isFinite(age) || age > maxChromeFeedAge || age < -maxChromeFeedClockSkew)
        throw new Error('Chrome for Testing feed timestamp is invalid or older than 48 hours')
    return { version, timestamp: feed.timestamp }
}

const fetchJsonFromUpstream = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`Upstream request failed (${response.status}): ${url}`)
    return response.json()
}

// Waits for both feeds so a failure is reported in source order, not by which request lost the race.
const fetchUpstream = async (fetchJson, now) => {
    const results = await Promise.allSettled([fetchJson(sources.electron), fetchJson(sources.chrome)])
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    const [electronFeed, chromeFeed] = results.map(result => result.value)
    const electron = parseElectronReleases(electronFeed)
    const chrome = parseChromeStable(chromeFeed, now)
    return { electron, chrome: chrome.version, chromeFeedTimestamp: chrome.timestamp, now }
}

// Release timing is optional assessment data, independent of the browser inventory.
const fetchChromeHistory = async (fetchJson, browserVersion, stableVersion) => {
    const requestUrl = `${sources.chromeHistory}&filter=${encodeURIComponent(`version>${browserVersion},version<=${stableVersion}`)}`
    const releases = []
    let url = requestUrl
    const seen = new Set()
    while (url) {
        if (seen.has(url)) throw new Error('Repeated Chrome history page')
        seen.add(url)
        const page = await fetchJson(url)
        if (!Array.isArray(page.releases)) throw new Error('Missing Chrome release history')
        releases.push(...page.releases)
        url = page.nextPageToken ? `${requestUrl}&pageToken=${encodeURIComponent(page.nextPageToken)}` : null
    }
    return releases
}

// Declared browsers

const readLockfile = directory =>
    parseAllDocuments(readFileSync(join(directory, 'pnpm-lock.yaml'), 'utf8')).map(document => {
        if (document.errors.length) throw document.errors[0]
        return document.toJS()
    })

const playwrightBrowsers = (name, version, read) => {
    const chromium = JSON.parse(read('browsers.json')).browsers?.filter(browser =>
        ['chromium', 'chromium-headless-shell'].includes(browser.name),
    )
    if (!chromium?.length) throw new Error(`Missing Chromium manifest for ${name}@${version}`)
    return chromium.map(browser => ({ browser: browser.name, browserVersion: browser.browserVersion }))
}

const puppeteerBrowsers = (name, version, read) => {
    const chrome = read('lib/esm/puppeteer/revisions.js').match(/\bchrome:\s*['"]([\d.]+)['"]/)?.[1]
    if (!chrome) throw new Error(`Missing Chrome revision for ${name}@${version}`)
    return [{ browser: 'chrome', browserVersion: chrome }]
}

// Reads package files as text. Downloaded dependency code is never imported or executed.
export const declaredBrowsers = (name, version, read) =>
    name === 'playwright-core'
        ? playwrightBrowsers(name, version, read)
        : puppeteerBrowsers(name, version, read)

// Electron's release feed, not the installed package, maps a version to its Chromium and Node.
const electronBrowsers = (version, electronReleases) => {
    const release = electronReleases.find(r => r.version === version)
    if (!release) throw new Error(`Unknown Electron release: ${version}`)
    parseVersion(release.node)
    return [{ browser: 'chromium', browserVersion: release.chrome, node: release.node }]
}

// pnpm can keep stale store entries, so only trust one whose identity exactly matches the lockfile.
const installedBrowsers = (directory, storeEntries, name, version) => {
    const entry = storeEntries.find(e => e === `${name}@${version}` || e.startsWith(`${name}@${version}_`))
    if (!entry) throw new Error(`Install locked package ${name}@${version} first`)
    const packageDirectory = join(directory, 'node_modules/.pnpm', entry, 'node_modules', name)
    const read = path => readFileSync(join(packageDirectory, path), 'utf8')
    const manifest = JSON.parse(read('package.json'))
    if (manifest.name !== name || manifest.version !== version)
        throw new Error('Installed package identity mismatch')
    return declaredBrowsers(name, version, read)
}

// Assessment

// The newest patch of each of the latest three stable Electron majors, keyed by major.
const supportedElectronLines = electronReleases => {
    const newestByMajor = new Map()
    for (const release of electronReleases) {
        const major = majorOf(release.version)
        const newest = newestByMajor.get(major)
        if (!newest || compareVersions(release.version, newest.version) > 0) newestByMajor.set(major, release)
    }
    const majorsNewestFirst = [...newestByMajor].sort(([a], [b]) => b - a)
    return new Map(majorsNewestFirst.slice(0, supportedElectronMajorCount))
}

// Older Electron lines can backport Chromium fixes. Require the current patch on that Electron line,
// and escalate unsupported lines, rather than guessing CVE applicability.
const assessElectron = (runtime, electronReleases, now) => {
    const latest = supportedElectronLines(electronReleases).get(majorOf(runtime.packageVersion))
    if (!latest)
        return {
            ...runtime,
            status: 'review-required',
            reason: 'Electron line is outside the latest three stable majors',
        }
    const status = latest.version === runtime.packageVersion ? 'current' : 'review-required'
    const newer = electronReleases.filter(
        release =>
            majorOf(release.version) === majorOf(runtime.packageVersion) &&
            compareVersions(release.version, runtime.packageVersion) > 0,
    )
    return {
        ...runtime,
        ...freshness(
            status,
            newer.map(release => release.fullDate),
            now,
        ),
        latestPackageVersion: latest.version,
        reason: 'Electron patch freshness; Chromium CVE applicability requires upstream backport evidence',
    }
}

// Use the earliest newer release, so a succession of releases cannot postpone an overdue update.
const freshness = (status, dates, now) => {
    if (status === 'current') return { status }
    const times = dates.map(date => {
        // Date.parse normalizes impossible calendar dates, such as November 31.
        const match =
            typeof date === 'string' && date.match(/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
        const time = Date.parse(date)
        if (!match || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== match[1])
            throw new Error('Missing or invalid upstream release time')
        return time
    })
    if (!times.length || times.some(time => !Number.isFinite(time) || time > now.getTime()))
        throw new Error('Missing or invalid upstream release time')
    const updateDueAt = new Date(Math.min(...times) + updateGrace).toISOString()
    return { status: now < new Date(updateDueAt) ? 'update-pending' : status, updateDueAt }
}

const assessBrowser = (runtime, { chrome, releases, timingError, now }) => {
    const status = compareVersions(runtime.browserVersion, chrome) < 0 ? 'review-required' : 'current'
    const newer = (releases ?? []).filter(
        release =>
            compareVersions(release.version, runtime.browserVersion) > 0 &&
            compareVersions(release.version, chrome) <= 0,
    )
    const dates = newer.map(release => release.serving?.startTime)
    const presentDates = dates.filter(date => date != null)
    // Validate supplied dates even when another entry lacks timing. Missing data cannot hide malformed data.
    const assessment = presentDates.length ? freshness(status, presentDates, now) : { status }
    const timingUnavailable =
        timingError ??
        (!newer.length
            ? 'No matching Chrome Stable release date'
            : dates.length !== presentDates.length
              ? 'Missing Chrome Stable release timestamp'
              : null)
    return {
        ...runtime,
        ...(status !== 'current' && timingUnavailable ? { status, timingUnavailable } : assessment),
        latestBrowserVersion: chrome,
        reason: 'Bundled Chrome compared with Chrome for Testing Stable; freshness is not a CVE verdict',
    }
}

export const assessRuntime = (runtime, upstream) => {
    parseVersion(runtime.browserVersion)
    return runtime.package === 'electron'
        ? assessElectron(runtime, upstream.electron, upstream.now ?? new Date())
        : assessBrowser(runtime, { ...upstream, now: upstream.now ?? new Date() })
}

// Report

// A failure for one locked version is recorded against it, and the remaining versions are still
// inventoried. The caller treats a thrown error as unknown coverage for the whole inventory.
const inventoryRuntimes = async (directory, lockfile, upstream, fetchJson) => {
    const histories = new Map()
    const history = browserVersion => {
        if (!histories.has(browserVersion))
            histories.set(
                browserVersion,
                fetchChromeHistory(fetchJson, browserVersion, upstream.chrome).then(
                    releases => ({ releases }),
                    error => ({ timingError: error.message }),
                ),
            )
        return histories.get(browserVersion)
    }
    const storeEntries = readdirSync(join(directory, 'node_modules/.pnpm'))
    const runtimes = []
    const errors = []
    for (const name of runtimePackages) {
        const versions = lockVersions(lockfile, name)
        if (!versions.length && requiredRuntimePackages.has(name))
            errors.push(`Runtime package missing from lockfile: ${name}`)
        for (const version of versions) {
            try {
                const browsers =
                    name === 'electron'
                        ? electronBrowsers(version, upstream.electron)
                        : installedBrowsers(directory, storeEntries, name, version)
                // Assess every browser before recording any, so a version is inventoried whole or not at all.
                const assessed = await Promise.all(
                    browsers.map(async browser => {
                        const needsHistory =
                            name !== 'electron' &&
                            compareVersions(browser.browserVersion, upstream.chrome) < 0
                        const timing = needsHistory ? await history(browser.browserVersion) : {}
                        return assessRuntime(
                            { package: name, packageVersion: version, ...browser },
                            { ...upstream, ...timing },
                        )
                    }),
                )
                runtimes.push(...assessed)
            } catch (error) {
                errors.push(`${name}@${version}: ${error.message}`)
            }
        }
    }
    return { runtimes, errors }
}

export const checkRuntimes = async ({
    directory = root,
    fetchJson = fetchJsonFromUpstream,
    now = new Date(),
} = {}) => {
    const report = {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim(),
        sources,
        inventoryKind: 'lockfile-matched package declarations, not installed or shipped binary attestation',
        chromeFeedTimestamp: null,
        runtimes: [],
        errors: [],
    }
    try {
        const lockfile = readLockfile(directory)
        const upstream = await fetchUpstream(fetchJson, now)
        report.chromeFeedTimestamp = upstream.chromeFeedTimestamp
        Object.assign(report, await inventoryRuntimes(directory, lockfile, upstream, fetchJson))
    } catch (error) {
        report.errors.push(error.message)
    }
    report.status =
        report.errors.length || report.runtimes.some(r => r.status === 'review-required')
            ? 'review-required'
            : report.runtimes.some(r => r.status === 'update-pending')
              ? 'update-pending'
              : 'current'

    const output = join(directory, 'dist/security')
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'runtimes.json'), `${JSON.stringify(report, null, 2)}\n`)
    return report
}

// Gate policy. Unknown coverage (any inventory error) fails every run. PR runs pass `inventoryOnly`:
// they report every freshness review, including newly introduced stale runtimes, without failing on
// them. Main, scheduled, and manual runs fail on overdue reviews, allowing pending updates.
export const runtimeGateFailed = (report, { inventoryOnly }) =>
    report.errors.length > 0 || (!inventoryOnly && report.status === 'review-required')

export const describeRuntime = runtime =>
    `${runtime.status.toUpperCase()} ${runtime.package}@${runtime.packageVersion}: ` +
    `${runtime.browser} ${runtime.browserVersion}${runtime.node ? `, Node ${runtime.node}` : ''}` +
    (runtime.updateDueAt ? `; update due ${runtime.updateDueAt}` : '') +
    (runtime.timingUnavailable ? `; release timing unavailable: ${runtime.timingUnavailable}` : '')

export const stepSummary = (report, { inventoryOnly }) => {
    const reviews = report.runtimes.filter(runtime => runtime.status === 'review-required').length
    const pending = report.runtimes.filter(runtime => runtime.status === 'update-pending').length
    const enforcement = inventoryOnly
        ? 'This PR reports freshness findings. Main and scheduled scans enforce them.'
        : 'This run enforces freshness findings.'
    return (
        `Runtime inventory: ${reviews} freshness reviews, ${report.errors.length} inventory errors. ` +
        `${pending} updates pending within the seven-day grace period. See the runtime-security artifact.\n${enforcement}\n`
    )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const policy = { inventoryOnly: process.argv.includes('--inventory-only') }
    const report = await checkRuntimes()
    for (const runtime of report.runtimes) console.log(describeRuntime(runtime))
    for (const error of report.errors) console.error(`UNKNOWN ${error}`)
    console.log('Runtime freshness is not proof of CVE coverage. Report: dist/security/runtimes.json')
    if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, stepSummary(report, policy))
    if (runtimeGateFailed(report, policy)) process.exitCode = 1
}
