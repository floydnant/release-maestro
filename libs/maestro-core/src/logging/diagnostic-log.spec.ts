import {
    diagnosticFields,
    diagnosticEntry,
    rendererDiagnosticSchema,
    diagnosticErrorSummary,
} from './diagnostic-log'

describe('diagnostic inputs', () => {
    it('keeps bounded stack locations and typed context without message text or page data', () => {
        const error = Object.assign(new TypeError('Private mailbox and Bearer secret'), { code: 'EIO' })
        error.stack =
            'TypeError: Private\n    at read (/Users/name/private.js:12:8)\n    at https://private.test/bundle.js:1:2'
        const entry = diagnosticEntry(
            'error',
            'app',
            'renderer.exception',
            {
                subject: 'Private',
                authorization: 'secret',
                count: 3,
                mailbox: 42,
                itemId: 'private',
                errorCode: 'Bearer secret',
            },
            error,
        )
        expect(entry.fields).toEqual({
            errorName: 'TypeError',
            count: 3,
            messageRedacted: true,
            errorStack: 'at [code]:12:8\nat [code]:1:2',
        })
        expect(diagnosticErrorSummary(error)).toMatchObject({
            errorName: 'TypeError',
            errorCode: 'EIO',
            messageRedacted: true,
        })
    })
    it('allows only recognized transport codes from a nested fetch failure', () => {
        for (const code of ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN']) {
            expect(diagnosticErrorSummary(new TypeError('fetch failed', { cause: { code } }))).toMatchObject({
                errorName: 'TypeError',
                errorCode: code,
                errorMessage: 'fetch failed',
            })
        }
        expect(
            diagnosticErrorSummary(new TypeError('fetch failed', { cause: { code: 'UND_ERR_PRIVATE' } })),
        ).not.toHaveProperty('errorCode')
    })
    it('keeps actionable messages and mappable app coordinates across the persistence boundary', () => {
        const error = new Error('Value must be 0 or greater and less or equal to max')
        error.stack = [
            'Error: private',
            '    at f (release-maestro://app/chunk-D9_8wulZ.js:105:13)',
            '    at http://localhost:4200/main.js?token=private:95:12',
            '    at handler (/Users/private/App/maestro-electron/main.js:5:9)',
            '    at https://private.test/chunk-abcdefgh.js:1:2',
            '    at release-maestro://app/private.js:4:2',
        ].join('\n')
        const entry = diagnosticEntry('error', 'angular', 'angular.unhandled-error', {}, error)
        expect(diagnosticFields(entry.fields)).toEqual({
            errorName: 'Error',
            errorMessage: error.message,
            errorStack:
                'at f chunk-D9_8wulZ.js:105:13\nat main.js:95:12\nat handler main.js:5:9\nat [code]:1:2\nat [code]:4:2',
        })
        expect(
            diagnosticFields({ errorMessage: error.message + ' private', errorStack: 'at private.js:1:1' }),
        ).toEqual({})
        error.stack =
            'Error\n' + '    at release-maestro://app/polyfills-ABCDEFGH.js:123456:1234\n'.repeat(30)
        expect(
            String(
                diagnosticEntry('error', 'angular', 'angular.unhandled-error', {}, error).fields[
                    'errorStack'
                ],
            ).split('\n'),
        ).toHaveLength(16)
    })
    it.each([
        [String.raw`C:\Program Files (x86)\app.asar\maestro-electron\main.js`, 'main.js'],
        ['/Applications/App (1).app/maestro-electron/main.preload.js', 'main.preload.js'],
        ['/private (name)/unknown.js', '[code]'],
        ['/private/maestro-electron-development/main.js', 'main.js'],
        ['/private/maestro-electron-e2e/main.js', 'main.js'],
    ])('retains stack coordinates without the path for %s', (source, script) => {
        const error = new Error()
        error.stack = `Error\n    at fn (${source}:42:9)`
        expect(diagnosticEntry('error', 'app', 'app.failed', {}, error).fields['errorStack']).toBe(
            `at ${script === '[code]' ? '' : 'fn '}${script}:42:9`,
        )
    })
    it('removes private details from runtime errors without losing the failure type', () => {
        expect(
            diagnosticErrorSummary(new Error("Cannot read properties of null (reading 'Inbox')")),
        ).toMatchObject({ errorName: 'Error', errorMessage: 'Cannot read properties of null' })
        expect(diagnosticErrorSummary(new Error('NG0100: private'))).toMatchObject({
            messageRedacted: true,
            errorName: 'Error',
            errorCode: 'NG0100',
        })
        expect(diagnosticErrorSummary(Object.assign(new Error('NG0203'), { code: -203 }))).toMatchObject({
            errorName: 'Error',
            errorCode: 'NG0203',
        })
        expect(diagnosticErrorSummary('NG0100: private')).toEqual({
            errorCode: 'NG0100',
            errorName: 'Unknown',
            messageRedacted: true,
        })
        expect(diagnosticErrorSummary('secret')).toEqual({ errorName: 'Unknown', messageRedacted: true })
    })
    it('keeps new exception messages and their underlying failure without registering either', () => {
        const cause = Object.assign(new Error('table \x60feed_items\x60 already exists'), {
            name: 'SqliteError',
            code: 'SQLITE_ERROR',
        })
        const error = Object.assign(
            new Error("Failed to run the query '\n" + 'CREATE TABLE private_data;\n'.repeat(500), { cause }),
            { name: 'DrizzleError' },
        )
        error.stack =
            error.name +
            ': ' +
            error.message +
            '\n    at run (/private/node_modules/drizzle-orm/sqlite-core/dialect.cjs:43:2)'
        cause.cause = error
        const result = diagnosticFields(diagnosticErrorSummary(error))
        expect(result).toMatchObject({
            errorName: 'DrizzleError',
            errorMessage: 'Database query failed',
            messageRedacted: true,
            causeName: 'SqliteError',
            causeMessage: 'table feed_items already exists',
            causeCode: 'SQLITE_ERROR',
            errorStack: 'at run drizzle-orm:43:2',
            causeStack: expect.any(String),
        })
        expect(JSON.stringify(result)).not.toMatch(/private|CREATE TABLE|rootName/)
        expect(diagnosticErrorSummary(new Error('An unfamiliar migration failed'))).toMatchObject({
            errorMessage: 'An unfamiliar migration failed',
        })
        expect(
            diagnosticErrorSummary(new Error('[AppleMailImporter] Mailbox name is not set in settings')),
        ).toMatchObject({ errorMessage: '[AppleMailImporter] Mailbox name is not set in settings' })
    })
    it.each([
        'EACCES: permission denied, open /Users/Alice/Music/Secret Track.flac',
        'Cannot read C:\\Users\\Alice\\Secret Track.flac',
        'Could not load Alice Song.mp3',
        'Request failed for https://alice:password@private.invalid/secret?a=1',
        'Authentication failed: Authorization: Bearer Alice',
        'Error: api_key=Alice',
        'SQL: SELECT Alice AS value',
        'SQL: CREATE UNIQUE INDEX Alice',
        "Couldn't read playlist 'Alice'",
        'Unknown file Private Song.flac.',
        'db_password=Alice',
        'bandcampApiKey=Alice123',
        'service_api_key=Alice123',
        'Unknown file: Alice, Wonderland.flac',
        'Could not load Alice: Wonderland.flac',
        'Could not load Alice: Song Title.flac',
        'Could not load Alice: Secret Track.flac',
        'Unknown file Alice Session.3gp',
        'Unknown file Alice Session.669',
        'sessionToken=Alice',
        'auth_token=Alice',
        'Request failed: api_token=Alice123',
        'Invalid mailboxName=Alice',
        'settings.mailboxName is Alice',
        'plainBody: Alice',
        'htmlBody: Alice',
        "Error invoking remote method 'mail': AppleMailExportError: Alice",
        "ENOENT: no such file or directory, open '/Users/Music/O'Connor Private Song.flac'",
        "Access denied: '/Users/Music/Artist's Private Song.flac'",
        'Error: settings={"preferred":"Alice"}',
        'Error: subject: Alice',
        'Invalid recipient alice@example.com',
        'Unexpected token A, "Alice"... is not valid JSON',
        'Invalid input\n    at Alice (http://localhost:4200/main.js:4:2)',
    ])('protects sensitive data in errors and causes on subsequent reads: %s', message => {
        const error = new Error(message, { cause: new Error(message) })
        const fields = diagnosticErrorSummary(error)
        expect(fields.messageRedacted).toBe(true)
        expect(JSON.stringify(fields)).not.toMatch(/Alice|secret|private|example\.com/i)
        expect(diagnosticFields(fields)).toEqual(fields)
    })
    it('preserves qualified SQLite identifiers and the cause of an upgrade failure', () => {
        expect(diagnosticErrorSummary(new TypeError('this.items.map is not a function'))).toMatchObject({
            errorMessage: 'this.items.map is not a function',
        })
        const cause = Object.assign(new Error('no such column: artists.name'), { name: 'SqliteError' })
        expect(diagnosticErrorSummary(new Error('migration failed', { cause }))).toMatchObject({
            causeMessage: cause.message,
        })
    })
    it.each([
        ['SqliteError', 'table songs has no column named title'],
        ['SqliteError', 'duplicate column name: mailbox_name'],
        ['TypeError', 'this.items is not iterable'],
        ['TypeError', 'object null is not iterable (cannot read property Symbol(Symbol.iterator))'],
        ['TypeError', 'boolean true is not iterable (cannot read property Symbol(Symbol.iterator))'],
        ['TypeError', 'number 1e+21 is not iterable (cannot read property Symbol(Symbol.iterator))'],
        ['TypeError', 'number 5 is not iterable (cannot read property Symbol(Symbol.iterator))'],
        ['TypeError', 'undefined is not iterable (cannot read property Symbol(Symbol.iterator))'],
    ])('keeps actionable %s symbols in %s', (name, message) => {
        expect(diagnosticErrorSummary(Object.assign(new Error(message), { name }))).toMatchObject({
            errorMessage: message,
        })
    })
    it.each([
        '/Applications/Private.app/Contents/metadata-engine',
        String.raw`C:\Private\metadata-engine.exe`,
    ])('keeps the failed worker operation without its executable path (%s)', path => {
        const cause = Object.assign(new Error('spawn ' + path + ' ENOENT'), { code: 'ENOENT' })
        const error = new Error('metadata-engine failed to start: ' + cause.message, { cause })
        const fields = diagnosticFields(diagnosticErrorSummary(error))
        expect(fields).toMatchObject({
            errorMessage: 'metadata-engine failed to start: spawn [redacted]',
            causeCode: 'ENOENT',
            messageRedacted: true,
        })
        expect(JSON.stringify(fields)).not.toContain('Private')
    })
    it('does not persist arbitrary AppleScript, schema validation or metadata worker text', () => {
        for (const name of ['AppleMailExportError', 'ZodError', 'MetadataEngineException']) {
            const error = Object.assign(new Error('The family playlist'), { name })
            expect(diagnosticErrorSummary(error)).not.toHaveProperty('errorMessage')
        }
    })
    it('refuses arbitrary IPC names, nested objects and oversized payloads', () => {
        const entry = diagnosticEntry('warn', 'feed', 'feed.retry', { count: 1 })
        expect(rendererDiagnosticSchema.parse(entry)).toEqual(entry)
        for (const patch of [
            { event: 'app.start' },
            { scope: 'secret' },
            { time: NaN },
            { fields: { body: {} } },
            { fields: { count: 'a'.repeat(2049) } },
            { fields: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['a' + i, i])) },
        ]) {
            expect(rendererDiagnosticSchema.safeParse({ ...entry, ...patch }).success).toBe(false)
        }
    })
    it('cannot throw while reporting a hostile rejection', () => {
        const error = Object.defineProperty(new Error(), 'stack', {
            get() {
                throw new Error('inaccessible')
            },
        })
        expect(diagnosticEntry('error', 'app', 'renderer.exception', {}, error).fields).toEqual({
            errorName: 'Error',
        })
    })
})
