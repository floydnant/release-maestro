import { test } from '@jest/globals'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const checker = fileURLToPath(new URL('./typecheck-javascript.mjs', import.meta.url))
const config = fileURLToPath(new URL('../jsconfig.json', import.meta.url))

test('checks tracked and new JavaScript in hidden directories, including files with sibling declarations', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'javascript-check-'))
    const check = () => spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' })
    try {
        execFileSync('git', ['init', '--quiet'], { cwd })
        writeFileSync(join(cwd, 'jsconfig.json'), JSON.stringify({ extends: config }))
        // Exercise the configured globals without importing the host's dependency graph.
        const types = join(cwd, 'node_modules', '@types')
        mkdirSync(join(types, 'node'), { recursive: true })
        mkdirSync(join(types, 'jest'), { recursive: true })
        writeFileSync(join(types, 'node', 'index.d.ts'), 'declare const process: { pid: number }')
        writeFileSync(join(types, 'jest', 'index.d.ts'), 'declare function expect(value: unknown): unknown')
        mkdirSync(join(cwd, '.github'))
        writeFileSync(join(cwd, '.gitignore'), 'output.js\ntracked.cjs\n')
        const invalid = 'export default (42).toUpperCase()'
        writeFileSync(join(cwd, 'output.js'), invalid)
        writeFileSync(join(cwd, 'tracked.cjs'), 'module.exports = process.pid')
        execFileSync('git', ['add', '--force', 'tracked.cjs'], { cwd })
        const valid = check()
        assert.equal(valid.status, 0, valid.stderr)

        writeFileSync(join(cwd, 'tracked.cjs'), 'module.exports = (42).toUpperCase()')
        for (const ext of ['js', 'mjs', 'jsx']) writeFileSync(join(cwd, '.github', `input.${ext}`), invalid)
        writeFileSync(join(cwd, '.github', 'input.d.ts'), 'export {}')
        writeFileSync(join(cwd, 'unchecked.js'), '// @ts-nocheck\n' + invalid)
        writeFileSync(join(cwd, 'node.cjs'), 'expect(document.title).toBe("test")')
        writeFileSync(join(cwd, 'model.ts'), 'export type Options = MisspelledType')
        writeFileSync(
            join(cwd, 'consumer.cjs'),
            '/** @import { Options } from "./model.js" */\n/** @type {Options} */\nmodule.exports = {}',
        )
        const result = check()
        assert.equal(result.status, 1, result.stderr)
        assert.match(result.stderr, /node\.cjs.*'document'/)
        assert.match(result.stderr, /node\.cjs.*'expect'/)
        assert.match(result.stderr, /model\.ts.*MisspelledType/)
        for (const path of ['tracked.cjs', 'input.js', 'input.mjs', 'input.jsx', 'unchecked.js']) {
            assert.ok(result.stderr.includes(path), result.stderr)
        }
        assert.doesNotMatch(result.stderr, /output\.js/)
    } finally {
        rmSync(cwd, { force: true, recursive: true })
    }
})
