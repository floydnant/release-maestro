import { createRendererLogger } from './logger'

describe('renderer logging', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'maestro')
    afterEach(() => {
        jest.restoreAllMocks()
        if (original) Object.defineProperty(window, 'maestro', original)
        else Reflect.deleteProperty(window, 'maestro')
    })
    it.each(['browser', 'desktop', 'closed'])('preserves DevTools in %s', mode => {
        const logDiagnostic = jest.fn(async () => {
            if (mode === 'closed') throw new Error('closed')
        })
        Object.defineProperty(window, 'maestro', {
            configurable: true,
            value: mode === 'browser' ? undefined : { logDiagnostic },
        })
        const warn = jest.spyOn(console, 'warn').mockImplementation()
        createRendererLogger('feed').warn('feed.retry', { attempt: 2, url: 'https://example.test/secret' })
        expect(warn).toHaveBeenCalledWith('[feed] feed.retry', { attempt: 2 })
        if (mode === 'browser') expect(logDiagnostic).not.toHaveBeenCalled()
        else
            expect(logDiagnostic).toHaveBeenCalledWith({
                level: 'warn',
                scope: 'feed',
                event: 'feed.retry',
                fields: { attempt: 2 },
                time: expect.any(Number),
            })
    })
})
