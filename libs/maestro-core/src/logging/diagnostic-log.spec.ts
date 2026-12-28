import { diagnosticEntry, rendererDiagnosticSchema, diagnosticErrorSummary } from './diagnostic-log'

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
            errorStack: 'at [code]:12:8\nat [code]:1:2',
        })
        expect(diagnosticErrorSummary(error)).toEqual({ errorName: 'TypeError', errorCode: 'EIO' })
    })
    it('allows only recognized transport codes from a nested fetch failure', () => {
        for (const code of ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN']) {
            expect(diagnosticErrorSummary(new TypeError('fetch failed', { cause: { code } }))).toEqual({
                errorName: 'TypeError',
                errorCode: code,
            })
        }
        expect(
            diagnosticErrorSummary(new TypeError('fetch failed', { cause: { code: 'UND_ERR_PRIVATE' } })),
        ).toEqual({ errorName: 'TypeError' })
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
