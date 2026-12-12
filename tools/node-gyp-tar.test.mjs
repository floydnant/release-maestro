import { test } from '@jest/globals'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const rebuildRequire = createRequire(require.resolve('@electron/rebuild'))
const gypEntry = rebuildRequire.resolve('node-gyp/bin/node-gyp.js')
const tar = createRequire(gypEntry)('tar')

for (const corruptChecksum of [false, true]) {
    test(`node-gyp downloads headers with tar 8, corrupt checksum: ${corruptChecksum}`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'gyp-tar-'))
        const version = '24.22.3'
        const archiveName = `node-v${version}-headers.tar.gz`
        const header = `node-v${version}/include/node/node.h`
        const library = Buffer.from('test import library')
        /** @param {Buffer} value */
        const digest = value => createHash('sha256').update(value).digest('hex')
        const server = createServer()
        try {
            await mkdir(join(root, `node-v${version}/include/node`), { recursive: true })
            await writeFile(join(root, header), '// fixture header\n')
            const archivePath = join(root, archiveName)
            await tar.create({ cwd: root, file: archivePath, gzip: true }, [header])
            const archive = await readFile(archivePath)
            const checksums = [
                `${corruptChecksum ? '0'.repeat(64) : digest(archive)}  ${archiveName}`,
                ...['x64', 'arm64', 'x86'].map(arch => `${digest(library)}  win-${arch}/node.lib`),
            ].join('\n')
            server.on('request', (request, response) => {
                if (request.url?.endsWith(archiveName)) response.end(archive)
                else if (request.url?.endsWith('SHASUMS256.txt')) response.end(checksums)
                else if (request.url?.endsWith('/node.lib')) response.end(library)
                else {
                    response.statusCode = 404
                    response.end()
                }
            })
            await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
            const address = server.address()
            assert.ok(address && typeof address === 'object')
            const result = await new Promise((resolve, reject) => {
                const child = spawn(
                    process.execPath,
                    [
                        gypEntry,
                        'install',
                        version,
                        `--dist-url=http://127.0.0.1:${address.port}`,
                        `--devdir=${join(root, 'cache')}`,
                    ],
                    {
                        env: { ...process.env, NO_PROXY: '127.0.0.1' },
                        timeout: 10000,
                        killSignal: 'SIGKILL',
                    },
                )
                let output = ''
                child.stdout.on('data', data => {
                    output += data
                })
                child.stderr.on('data', data => {
                    output += data
                })
                child.on('error', reject)
                child.on('close', code => resolve({ code, output }))
            })
            if (corruptChecksum) {
                assert.notEqual(result.code, 0, result.output)
                assert.match(result.output, /checksum/)
            } else {
                assert.equal(result.code, 0, result.output)
                assert.equal(
                    await readFile(join(root, 'cache', version, 'include/node/node.h'), 'utf8'),
                    '// fixture header\n',
                )
            }
        } finally {
            if (server.listening) await new Promise(resolve => server.close(resolve))
            await rm(root, { recursive: true, force: true })
        }
    }, 20000)
}
