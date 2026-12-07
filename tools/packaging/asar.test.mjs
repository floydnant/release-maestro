import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '@jest/globals'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('app-builder-lib'))
const universalRequire = createRequire(builderRequire.resolve('@electron/universal'))
const asar = universalRequire('@electron/asar')
const { mergeASARs } = universalRequire(
    join(dirname(builderRequire.resolve('@electron/universal')), 'asar-utils.js'),
)

// The macOS universal merger assumes POSIX archive paths, including on Linux CI.
const testUniversalPackaging = process.platform === 'win32' ? test.skip : test

testUniversalPackaging('the universal packager creates an ASAR with file contents and dotfiles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asar-regression-'))
    try {
        const source = join(root, 'app')
        await mkdir(join(source, 'nested'), { recursive: true })
        await writeFile(join(source, 'nested', 'main.js'), 'module.exports = 42\n')
        await writeFile(join(source, '.config'), 'configuration\n')
        const archive = join(root, 'app.asar')
        const arm64Archive = join(root, 'arm64.asar')
        const mergedArchive = join(root, 'universal.asar')
        let timer
        try {
            await Promise.race([
                (async () => {
                    await asar.createPackageWithOptions(source, archive, {})
                    await asar.createPackageWithOptions(source, arm64Archive, {})
                    await mergeASARs({
                        x64AsarPath: archive,
                        arm64AsarPath: arm64Archive,
                        outputAsarPath: mergedArchive,
                    })
                })(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('ASAR creation did not complete')), 2000)
                }),
            ])
        } finally {
            clearTimeout(timer)
        }
        assert.deepEqual(asar.listPackage(mergedArchive).sort(), ['/.config', '/nested', '/nested/main.js'])
        assert.equal(asar.extractFile(mergedArchive, 'nested/main.js').toString(), 'module.exports = 42\n')
        assert.equal(asar.extractFile(mergedArchive, '.config').toString(), 'configuration\n')
    } finally {
        await rm(root, { recursive: true, force: true })
    }
})
