import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from '@jest/globals'
import {
    assessRuntime,
    checkRuntimes,
    compareVersions,
    declaredBrowsers,
    runtimeGateFailed,
    sources,
    stepSummary,
} from './runtimes.mjs'

const upstream = {
    now: new Date('2026-11-03T22:00:00Z'),
    releases: [{ version: '156.0.8078.80', serving: { startTime: '2026-10-01T00:00:00Z' } }],
    chrome: '156.0.8078.80',
    electron: [
        { version: '45.0.2', chrome: '156.0.8078.80', node: '24.22.0', fullDate: '2026-10-01T00:00:00Z' },
        { version: '44.9.4', chrome: '152.0.7977.180', node: '24.22.0', fullDate: '2026-10-01T00:00:00Z' },
        { version: '44.9.0', chrome: '152.0.7977.167', node: '24.22.0', fullDate: '2026-10-01T00:00:00Z' },
        { version: '43.9.0', chrome: '150.0.7777.100', node: '24.22.0', fullDate: '2026-10-01T00:00:00Z' },
    ],
}

describe('assessRuntime', () => {
    test('flags the Chromium build in the incident and compares patch numbers numerically', () => {
        const stale = { package: 'playwright-core', browserVersion: '156.0.8078.4' }
        assert.equal(assessRuntime(stale, upstream).status, 'review-required')
        assert.equal(compareVersions('156.0.8078.100', upstream.chrome), 1)
        const current = { package: 'puppeteer-core', browserVersion: upstream.chrome }
        assert.equal(assessRuntime(current, upstream).status, 'current')
        assert.throws(() => compareVersions(undefined, upstream.chrome), /Invalid runtime version/)
    })

    test('checks Electron patch freshness without claiming older Chromium lacks backported fixes', () => {
        const runtime = { package: 'electron', packageVersion: '44.9.4', browserVersion: '152.0.7977.180' }
        assert.equal(assessRuntime(runtime, upstream).status, 'current')
        const olderPatch = assessRuntime({ ...runtime, packageVersion: '44.9.0' }, upstream)
        assert.equal(olderPatch.status, 'review-required')
        assert.equal(olderPatch.latestPackageVersion, '44.9.4')
        const unsupportedLine = assessRuntime({ ...runtime, packageVersion: '42.9.0' }, upstream)
        assert.equal(unsupportedLine.status, 'review-required')
        assert.match(unsupportedLine.reason, /outside the latest three stable majors/)
    })

    test.each(['electron', 'playwright-core', 'puppeteer-core'])(
        '%s allows seven days, then fails without resetting for newer releases',
        packageName => {
            const runtime = { package: packageName, packageVersion: '44.9.0', browserVersion: '155.0.1.1' }
            const date = '2026-11-01T00:00:00Z'
            const feeds = {
                ...upstream,
                electron: upstream.electron.map(release => ({ ...release, fullDate: date })),
                releases: [{ version: upstream.chrome, serving: { startTime: date } }],
                now: new Date('2026-11-07T23:59:59Z'),
            }
            const pending = assessRuntime(runtime, feeds)
            assert.equal(pending.status, 'update-pending')
            assert.equal(pending.updateDueAt, '2026-11-08T00:00:00.000Z')
            assert.equal(
                runtimeGateFailed(
                    { status: 'update-pending', errors: [], runtimes: [pending] },
                    { inventoryOnly: false },
                ),
                false,
            )
            feeds.now = new Date(pending.updateDueAt)
            feeds.electron.push({
                ...upstream.electron[0],
                version: '44.9.5',
                fullDate: feeds.now.toISOString(),
            })
            feeds.releases.push({ version: upstream.chrome, serving: { startTime: feeds.now.toISOString() } })
            assert.equal(assessRuntime(runtime, feeds).status, 'review-required')
        },
    )

    test('missing release timing fails closed and unsupported Electron gets no grace', () => {
        const runtime = { package: 'electron', packageVersion: '44.9.0', browserVersion: '152.0.1.1' }
        assert.throws(
            () =>
                assessRuntime(runtime, {
                    ...upstream,
                    electron: upstream.electron.map(({ fullDate, ...release }) => release),
                }),
            /release time/,
        )
        assert.equal(
            assessRuntime({ ...runtime, packageVersion: '42.0.0' }, upstream).status,
            'review-required',
        )
        const missing = assessRuntime(
            { package: 'playwright-core', browserVersion: '155.0.1.1' },
            { ...upstream, releases: [] },
        )
        assert.equal(missing.status, 'review-required')
        assert.match(missing.timingUnavailable ?? '', /No matching/)
    })

    test('a Chrome for Testing build absent from platform history stays a freshness review', () => {
        const runtime = {
            package: 'puppeteer-core',
            packageVersion: '24.41.0',
            browserVersion: '147.0.7727.56',
        }
        const assessed = assessRuntime(runtime, {
            ...upstream,
            chrome: '147.0.7727.57',
            releases: [
                { version: '147.0.7727.55', serving: { startTime: '2026-10-01T00:00:00Z' } },
                { version: '147.0.7727.101', serving: { startTime: '2026-10-02T00:00:00Z' } },
            ],
        })
        assert.equal(assessed.browserVersion, runtime.browserVersion)
        assert.equal(assessed.status, 'review-required')
        assert.equal(assessed.updateDueAt, undefined)
        assert.match(assessed.timingUnavailable ?? '', /No matching/)
        const dated = assessRuntime(runtime, {
            ...upstream,
            chrome: '147.0.7727.57',
            now: new Date('2026-04-16T00:00:00Z'),
            releases: [
                {
                    name: 'chrome/platforms/mac/channels/stable/versions/147.0.7727.57/releases/1776274858',
                    version: '147.0.7727.57',
                    serving: { startTime: '2026-04-15T17:40:58.072656Z' },
                },
            ],
        })
        assert.equal(dated.status, 'update-pending')
        assert.equal(dated.updateDueAt, '2026-04-22T17:40:58.072Z')
    })

    test.each(['2026-11-31T00:00:00Z', '2026-02-29T00:00:00Z', '2026-13-01T00:00:00Z'])(
        'rejects impossible Electron release date %s',
        fullDate => {
            assert.throws(
                () =>
                    assessRuntime(
                        { package: 'electron', packageVersion: '44.9.0', browserVersion: '152.0.1.1' },
                        {
                            ...upstream,
                            now: new Date('2026-12-03T00:00:00Z'),
                            electron: upstream.electron.map(release => ({ ...release, fullDate })),
                        },
                    ),
                /release time/,
            )
        },
    )

    test('finds the newest Electron patch without relying on feed order', () => {
        const runtime = { package: 'electron', packageVersion: '44.9.4', browserVersion: '152.0.7977.180' }
        const assessed = assessRuntime(runtime, { ...upstream, electron: upstream.electron.toReversed() })
        assert.equal(assessed.status, 'current')
        assert.equal(assessed.latestPackageVersion, '44.9.4')
    })
})

test('parses browser declarations as data and rejects changed manifest formats', () => {
    const puppeteer = declaredBrowsers('puppeteer-core', '1.0.0', () => "chrome: '148.0.7778.97'")
    assert.deepEqual(puppeteer, [{ browser: 'chrome', browserVersion: '148.0.7778.97' }])
    const manifest = JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: upstream.chrome }] })
    const playwright = declaredBrowsers('playwright-core', '1.0.0', () => manifest)
    assert.deepEqual(playwright, [{ browser: 'chromium', browserVersion: upstream.chrome }])
    assert.throws(
        () => declaredBrowsers('puppeteer-core', '1.0.0', () => 'format changed'),
        /Missing Chrome revision/,
    )
})

describe('checkRuntimes', () => {
    const historyUrl = `${sources.chromeHistory}&filter=${encodeURIComponent('version>155.0.1.1,version<=156.0.8078.80')}`
    const now = new Date('2026-11-03T22:00:00Z')
    const puppeteerDirectory = 'node_modules/.pnpm/puppeteer-core@2.0.0_peer@1/node_modules/puppeteer-core'
    /** @type {string} */
    let directory
    /** @type {Record<string, unknown>} */
    let feeds

    /**
     * @param {string} path
     * @param {string} contents
     */
    const write = (path, contents) => {
        mkdirSync(dirname(join(directory, path)), { recursive: true })
        writeFileSync(join(directory, path), contents)
    }
    /** @param {import('./runtimes.mjs').CheckOptions} [options] */
    const check = (options = {}) =>
        checkRuntimes({ directory, now, fetchJson: async url => feeds[url], ...options })

    // A git checkout with three locked runtime packages. Playwright has a current release and a stale
    // prerelease; Puppeteer is installed under a peer-suffixed store entry.
    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'maestro-runtime-test-'))
        /** @param {string[]} args */
        const git = args => execFileSync('git', args, { cwd: directory })
        git(['init', '--quiet'])
        git([
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '--allow-empty',
            '-qm',
            'test',
        ])

        write(
            'pnpm-lock.yaml',
            'packages:\n  electron@44.9.4: {}\n  playwright-core@1.0.0: {}\n  playwright-core@1.1.0-alpha: {}\n  puppeteer-core@2.0.0: {}\n',
        )
        for (const [version, chromium] of [
            ['1.0.0', upstream.chrome],
            ['1.1.0-alpha', '155.0.1.1'],
        ]) {
            const base = `node_modules/.pnpm/playwright-core@${version}/node_modules/playwright-core`
            write(`${base}/package.json`, JSON.stringify({ name: 'playwright-core', version }))
            write(
                `${base}/browsers.json`,
                JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: chromium }] }),
            )
        }
        write(
            `${puppeteerDirectory}/package.json`,
            JSON.stringify({ name: 'puppeteer-core', version: '2.0.0' }),
        )
        write(`${puppeteerDirectory}/lib/esm/puppeteer/revisions.js`, `chrome: '${upstream.chrome}'`)

        feeds = {
            [sources.electron]: upstream.electron,
            [historyUrl]: { releases: upstream.releases },
            [sources.chrome]: {
                timestamp: now.toISOString(),
                channels: { Stable: { version: upstream.chrome } },
            },
        }
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    test('inventories every locked browser declaration and writes the report', async () => {
        const report = await check()
        assert.deepEqual(report.errors, [])
        assert.deepEqual(
            report.runtimes.map(r => `${r.package}@${r.packageVersion} ${r.browserVersion} ${r.status}`),
            [
                'electron@44.9.4 152.0.7977.180 current',
                `playwright-core@1.0.0 ${upstream.chrome} current`,
                'playwright-core@1.1.0-alpha 155.0.1.1 review-required',
                `puppeteer-core@2.0.0 ${upstream.chrome} current`,
            ],
        )
        assert.equal(report.status, 'review-required')
        assert.deepEqual(
            JSON.parse(readFileSync(join(directory, 'dist/security/runtimes.json'), 'utf8')),
            report,
        )
    })

    test('pending inventory passes main while retaining its deadline in the report', async () => {
        write('pnpm-lock.yaml', 'packages:\n  electron@44.9.0: {}\n  playwright-core@1.0.0: {}\n')
        feeds[sources.electron] = upstream.electron.map(release => ({
            ...release,
            fullDate: '2026-11-02T00:00:00Z',
        }))
        const report = await check()
        assert.equal(report.status, 'update-pending')
        assert.equal(report.runtimes[0].updateDueAt, '2026-11-09T00:00:00.000Z')
        assert.equal(runtimeGateFailed(report, { inventoryOnly: false }), false)
        assert.match(stepSummary(report, { inventoryOnly: false }), /1 updates pending/)
    })

    test('follows Chrome history pagination', async () => {
        feeds[historyUrl] = { releases: upstream.releases, nextPageToken: 'next' }
        feeds[`${historyUrl}&pageToken=next`] = { releases: upstream.releases }
        assert.deepEqual((await check()).errors, [])
    })

    test('history outage preserves inventory and is a freshness review, not a PR inventory error', async () => {
        const report = await check({
            fetchJson: async url => {
                if (url === historyUrl) throw new Error('history offline')
                return feeds[url]
            },
        })
        assert.equal(report.runtimes.length, 4)
        assert.deepEqual(report.errors, [])
        const stale = report.runtimes.find(runtime => runtime.packageVersion === '1.1.0-alpha')
        assert(stale)
        assert.equal(stale.status, 'review-required')
        assert.equal(stale.timingUnavailable, 'history offline')
        assert.equal(runtimeGateFailed(report, { inventoryOnly: true }), false)
        assert.equal(runtimeGateFailed(report, { inventoryOnly: false }), true)
    })

    test('current browsers and Electron updates do not request Chrome history', async () => {
        write('pnpm-lock.yaml', 'packages:\n  electron@44.9.0: {}\n  playwright-core@1.0.0: {}\n')
        /** @type {string[]} */
        const calls = []
        const report = await check({
            fetchJson: async url => {
                calls.push(url)
                if (url === historyUrl) throw new Error('unnecessary history lookup')
                return feeds[url]
            },
        })
        assert.equal(
            calls.some(url => url.startsWith(sources.chromeHistory)),
            false,
        )
        assert.equal(report.runtimes.length, 2)
        assert.deepEqual(report.errors, [])
    })

    test('missing Chrome history preserves declarations without granting grace', async () => {
        feeds[historyUrl] = {}
        const report = await check()
        assert.equal(report.runtimes.length, 4)
        assert.deepEqual(report.errors, [])
        assert.match(report.runtimes[2].timingUnavailable ?? '', /Missing Chrome release history/)
    })

    test.each([{}, { serving: {} }, { serving: { startTime: null } }])(
        'missing Chrome timestamps preserve inventory without granting grace: %j',
        async timing => {
            feeds[historyUrl] = { releases: [{ version: upstream.chrome, ...timing }] }
            const report = await check()
            assert.equal(report.runtimes.length, 4)
            assert.deepEqual(report.errors, [])
            assert.equal(report.runtimes[2].status, 'review-required')
            assert.equal(report.runtimes[2].updateDueAt, undefined)
            assert.match(report.runtimes[2].timingUnavailable ?? '', /Missing.*timestamp/)
            assert.equal(runtimeGateFailed(report, { inventoryOnly: true }), false)
            assert.equal(runtimeGateFailed(report, { inventoryOnly: false }), true)
        },
    )

    test('history requests restrict versions and preserve the filter across pages', async () => {
        /** @type {string[]} */
        const calls = []
        feeds[historyUrl] = { releases: upstream.releases, nextPageToken: 'next' }
        feeds[`${historyUrl}&pageToken=next`] = { releases: upstream.releases }
        await check({
            fetchJson: async url => {
                calls.push(url)
                return feeds[url]
            },
        })
        const requests = calls.filter(url => url.startsWith(sources.chromeHistory))
        assert.equal(requests.length, 2)
        for (const url of requests)
            assert.equal(new URL(url).searchParams.get('filter'), 'version>155.0.1.1,version<=156.0.8078.80')
    })

    test('rejects invalid calendar dates as inventory errors', async () => {
        feeds[historyUrl] = {
            releases: [
                {
                    version: upstream.chrome,
                    serving: { startTime: '2026-11-31T00:00:00Z' },
                },
            ],
        }
        const report = await check({
            now: new Date('2026-12-03T00:00:00Z'),
            fetchJson: async url =>
                url === sources.chrome
                    ? {
                          timestamp: '2026-12-03T00:00:00Z',
                          channels: { Stable: { version: upstream.chrome } },
                      }
                    : feeds[url],
        })
        assert.match(report.errors[0], /invalid upstream release time/)
        assert.equal(runtimeGateFailed(report, { inventoryOnly: true }), true)
    })

    test('records unknown coverage when upstream is unreachable', async () => {
        const report = await check({
            fetchJson: async () => {
                throw new Error('offline')
            },
        })
        assert.equal(report.status, 'review-required')
        assert.deepEqual(report.runtimes, [])
        assert.deepEqual(report.errors, ['offline'])
        assert.match(readFileSync(join(directory, 'dist/security/runtimes.json'), 'utf8'), /offline/)
    })

    test.each([null, { version: 45 }, { version: 'invalid' }])(
        'a malformed Electron release makes coverage unknown even with a current release: %j',
        async release => {
            write('pnpm-lock.yaml', 'packages:\n  electron@44.9.4: {}\n  playwright-core@1.0.0: {}\n')
            feeds[sources.electron] = [upstream.electron[1], release]
            const report = await check()
            assert.equal(report.status, 'review-required')
            assert.match(report.errors[0], /Invalid Electron release feed/)
            assert.equal(runtimeGateFailed(report, { inventoryOnly: true }), true)
        },
    )

    test('valid Electron prereleases do not count as stable updates', async () => {
        write('pnpm-lock.yaml', 'packages:\n  electron@44.9.4: {}\n  playwright-core@1.0.0: {}\n')
        feeds[sources.electron] = [...upstream.electron, { version: '44.9.5-beta.1' }]
        const report = await check()
        assert.deepEqual(report.errors, [])
        assert.equal(report.status, 'current')
    })

    test('an impossible Chrome feed timestamp cannot establish fresh coverage', async () => {
        feeds[sources.chrome] = {
            timestamp: '2026-11-31T00:00:00Z',
            channels: { Stable: { version: upstream.chrome } },
        }
        const report = await check({ now: new Date('2026-12-01T01:00:00Z') })
        assert.deepEqual(report.runtimes, [])
        assert.match(report.errors[0], /timestamp/)
        assert.equal(runtimeGateFailed(report, { inventoryOnly: true }), true)
    })

    test('records unknown coverage when the Chrome feed is stale', async () => {
        feeds[sources.chrome] = {
            timestamp: '2026-10-01T00:00:00Z',
            channels: { Stable: { version: upstream.chrome } },
        }
        const report = await check()
        assert.deepEqual(report.runtimes, [])
        assert.match(report.errors[0], /older than 48 hours/)
    })

    test('records a missing manifest against its version and inventories the rest', async () => {
        rmSync(join(directory, puppeteerDirectory, 'lib/esm/puppeteer/revisions.js'))
        const report = await check()
        assert.equal(report.status, 'review-required')
        assert.equal(report.errors.length, 1)
        assert.match(report.errors[0], /^puppeteer-core@2\.0\.0: /)
        assert.equal(report.runtimes.length, 3)
    })

    test('does not inventory Puppeteer when no dependency locks it, even with stale store entries', async () => {
        write('pnpm-lock.yaml', 'packages:\n  electron@44.9.4: {}\n  playwright-core@1.0.0: {}\n')
        const report = await check()
        assert.deepEqual(report.errors, [])
        assert.equal(report.status, 'current')
        assert.deepEqual(
            report.runtimes.map(r => r.package),
            ['electron', 'playwright-core'],
        )
    })

    test('records required runtimes missing from the lockfile', async () => {
        write('pnpm-lock.yaml', 'packages:\n  puppeteer-core@2.0.0: {}\n')
        const report = await check()
        assert.deepEqual(report.errors, [
            'Runtime package missing from lockfile: electron',
            'Runtime package missing from lockfile: playwright-core',
        ])
        assert.equal(report.status, 'review-required')
    })

    test('fails when locked Puppeteer is not installed', async () => {
        rmSync(join(directory, puppeteerDirectory), { recursive: true })
        const report = await check()
        assert.equal(report.errors.length, 1)
        assert.match(report.errors[0], /^puppeteer-core@2\.0\.0: /)
        assert.equal(report.status, 'review-required')
    })

    test('rejects a store entry whose installed identity differs from the lockfile', async () => {
        write(
            `${puppeteerDirectory}/package.json`,
            JSON.stringify({ name: 'puppeteer-core', version: '1.9.0' }),
        )
        const report = await check()
        assert.deepEqual(report.errors, ['puppeteer-core@2.0.0: Installed package identity mismatch'])
    })
})

describe('runtime gate', () => {
    const review = { status: 'review-required', runtimes: [{ status: 'review-required' }], errors: [] }
    const unknown = { ...review, errors: ['upstream unavailable'] }

    test('PR inventory reports freshness reviews but always fails on unknown coverage', () => {
        assert.equal(runtimeGateFailed(review, { inventoryOnly: true }), false)
        assert.equal(runtimeGateFailed(unknown, { inventoryOnly: true }), true)
        assert.match(stepSummary(review, { inventoryOnly: true }), /1 freshness reviews.*\n.*PR reports/)
    })

    test('main, scheduled, and manual runs enforce freshness reviews and unknown coverage', () => {
        assert.equal(runtimeGateFailed(review, { inventoryOnly: false }), true)
        assert.equal(runtimeGateFailed(unknown, { inventoryOnly: false }), true)
        assert.equal(runtimeGateFailed({ status: 'current', errors: [] }, { inventoryOnly: false }), false)
        assert.match(stepSummary(review, { inventoryOnly: false }), /This run enforces freshness findings/)
    })
})
