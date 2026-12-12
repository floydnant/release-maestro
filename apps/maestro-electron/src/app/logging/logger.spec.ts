import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('main diagnostic logging', () => {
    let directory: string
    let backup: string
    let currentFile: string
    let logging: typeof import('./logger')
    let processOn: jest.SpyInstance<NodeJS.Process, Parameters<NodeJS.Process['on']>>

    beforeEach(async () => {
        jest.resetModules()
        directory = fs.mkdtempSync(join(tmpdir(), 'maestro-logging-'))
        processOn = jest.spyOn(process, 'on').mockImplementation(() => process)
        logging = await import('./logger')
        backup = join(directory, 'main.old.log')
        currentFile = join(directory, 'main.log')
        jest.spyOn(console, 'info').mockImplementation()
    })

    afterEach(() => {
        jest.restoreAllMocks()
        fs.rmSync(directory, { recursive: true, force: true })
    })

    it.each(['{"event":"unfinished', '{"event":"previous"}'])(
        'keeps the first event separate from an unterminated record on restart (%s)',
        lastLine => {
            fs.writeFileSync(currentFile, lastLine)
            logging.initializeLogging(directory, true)
            logging.createMainLogger('app').info('app.start')

            const [existing, startup] = fs.readFileSync(currentFile, 'utf8').split('\n')
            expect(existing).toBe(lastLine)
            expect(JSON.parse(startup ?? '')).toMatchObject({ event: 'app.start' })
        },
    )

    it('restricts existing logs when starting a new session', () => {
        for (const path of [currentFile, backup]) {
            fs.writeFileSync(path, '')
            fs.chmodSync(path, 0o644)
        }
        logging.initializeLogging(directory, true)
        logging.createMainLogger('app').info('app.start')
        const permissionMask = process.platform === 'win32' ? 0o600 : 0o777
        for (const path of [currentFile, backup]) {
            expect(fs.statSync(path).mode & permissionMask).toBe(0o600)
        }
    })

    it('writes sanitized unhandled promise rejections to the file', async () => {
        logging.initializeLogging(directory, true)
        const listener = processOn.mock.calls.find(([event]) => event === 'unhandledRejection')?.[1]
        expect(listener).toBeDefined()
        listener?.(new Error('could not load /Users/alice/Private Music/index.html'))

        const lines = await logging.readDiagnosticLines()
        expect(lines.map(line => JSON.parse(line))).toContainEqual(
            expect.objectContaining({
                level: 'error',
                source: 'main',
                event: 'process.unhandled-rejection',
                fields: expect.objectContaining({ errorMessage: 'could not load [path]' }),
            }),
        )
        expect(lines.join('\n')).not.toContain('Private Music')
    })

    it.each([false, true])('keeps complete records after rotation, rename failure: %s', async renameFails => {
        const electronLog = await import('electron-log/node')
        logging.initializeLogging(directory, true)
        electronLog.default.transports.file.maxSize = 4_096
        const previous = JSON.stringify({ event: 'previous.backup' })
        fs.writeFileSync(backup, `${previous}\n`)
        const rename = jest.spyOn(fs, 'renameSync')
        if (renameFails) {
            rename.mockImplementation(() => {
                throw Object.assign(new Error('backup is locked'), { code: 'EPERM' })
            })
        }
        const log = logging.createMainLogger('rotation')
        for (let index = 0; index < 40; index++) {
            log.info('rotation.event', { index, text: '音楽'.repeat(80) })
        }

        expect(rename).toHaveBeenCalled()
        const lines = await logging.readDiagnosticLines()
        const current = fs.readFileSync(currentFile, 'utf8').trim().split('\n')
        // Check the files too: filtering invalid lines at export must not conceal a broken writer.
        for (const line of [...lines, ...current]) expect(() => JSON.parse(line)).not.toThrow()
        expect(current.map(line => JSON.parse(line))).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ fields: expect.objectContaining({ index: 38 }) }),
                expect.objectContaining({ fields: expect.objectContaining({ index: 39 }) }),
            ]),
        )
        expect(fs.statSync(currentFile).size).toBeLessThan(5_000)
        if (renameFails) expect(fs.readFileSync(backup, 'utf8')).toBe(`${previous}\n`)
    })

    it('previews the newest 20 events across rotation and skips damaged records', async () => {
        logging.initializeLogging(directory, true)
        const log = logging.createMainLogger('scan')
        for (let index = 0; index < 21; index++) log.info('library.scan.finished', { index })
        fs.renameSync(currentFile, backup)
        fs.writeFileSync(currentFile, 'invalid\nnull\n')
        log.info('app.start')

        const preview = await logging.readDiagnosticPreview()
        expect(preview).toHaveLength(20)
        expect(preview[0]).toMatchObject({ event: 'app.start', level: 'info', source: 'main' })
        expect(preview[19]?.fields).toEqual({ index: 2 })
    })

    it('omits damaged legacy records from preview and export lines', async () => {
        logging.initializeLogging(directory, true)
        const older = JSON.stringify({ event: 'older.valid' })
        const newer = JSON.stringify({ event: 'newer.valid' })
        fs.writeFileSync(backup, `${older}\n[log cropped]\npartial-record}\n`)
        fs.writeFileSync(currentFile, `${newer}\n{"event":"incomplete`)

        await expect(logging.readDiagnosticLines()).resolves.toEqual([older, newer])
    })
})
