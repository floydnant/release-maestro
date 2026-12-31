import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { SidecarProcessService } from './sidecar-process.service'

const mockSpawn = jest.fn()
jest.mock('child_process', () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }))

const worker = (pid = 123) =>
    Object.assign(new EventEmitter(), {
        pid,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        kill: jest.fn(function (this: { killed: boolean }) {
            this.killed = true
            return true
        }),
    })

it('fails pending requests on a broken pipe and ignores the old worker exiting after restart', async () => {
    const first = worker()
    const second = worker()
    mockSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const sidecar = new SidecarProcessService('metadata-engine')
    const scan = sidecar.startRequest('prescan', { paths: ['/music'] })
    const cancel = sidecar.send('cancel', { requestId: scan.id })
    const failure = new Error('write EPIPE')
    first.stdin.emit('error', failure)
    await expect(scan.done).rejects.toBe(failure)
    await expect(cancel).rejects.toBe(failure)
    expect(first.kill).toHaveBeenCalledTimes(1)

    const ping = sidecar.startRequest('ping', {})
    first.emit('close', 1, null)
    const response = { type: 'response', id: ping.id, ok: true }
    second.stdout.write(JSON.stringify(response) + '\n')
    await expect(ping.done).resolves.toEqual(response)
    sidecar.stop()
})

it('preserves the original reason when the worker fails to spawn', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const service = new SidecarProcessService('metadata-engine')
    const ping = service.startRequest('ping', {})
    const cause = Object.assign(new Error('spawn metadata-engine EACCES'), { code: 'EACCES' })
    child.emit('error', cause)
    await expect(ping.done).rejects.toMatchObject({
        message: 'metadata-engine failed to start: spawn metadata-engine EACCES',
        cause,
    })
})

it('logs the termination requested by stop as a normal worker exit', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const sidecar = new SidecarProcessService('metadata-engine')
    const ping = sidecar.startRequest('ping', {})
    child.stdout.write(JSON.stringify({ type: 'response', id: ping.id, ok: true }) + '\n')
    await ping.done

    sidecar.stop()
    const info = jest.spyOn(console, 'info').mockImplementation()
    try {
        child.emit('close', null, 'SIGTERM')
        expect(info).toHaveBeenCalledWith(
            '[main:metadata-worker] worker.exited',
            expect.objectContaining({ signal: 'SIGTERM' }),
        )
    } finally {
        info.mockRestore()
    }
})

it.each<[{ exitCode: number | null; signalCode: NodeJS.Signals | null }]>([
    [{ exitCode: 1, signalCode: null }],
    [{ exitCode: null, signalCode: 'SIGKILL' }],
    [{ exitCode: null, signalCode: 'SIGTERM' }],
])('rejects old requests when the worker exits before its streams close (%o)', async exit => {
    const oldChild = worker(456)
    const newChild = worker()
    mockSpawn.mockReturnValueOnce(oldChild).mockReturnValueOnce(newChild)
    const service = new SidecarProcessService('metadata-engine')

    const first = service.startRequest('scan', {})
    const firstRejection = expect(first.done).rejects.toThrow('exited before its streams closed')
    // Node sets either exitCode or signalCode before 'close' after stdio drains.
    oldChild.exitCode = exit.exitCode
    oldChild.signalCode = exit.signalCode

    const replacement = service.startRequest('cancel', { requestId: first.id })
    await firstRejection

    oldChild.stdout.end()
    const panic = jest.spyOn(console, 'error').mockImplementation()
    try {
        oldChild.stderr.end(
            JSON.stringify({
                event: 'engine.panic',
                level: 'error',
                time: 123,
                requestId: null,
                module: 'metadata.rs',
                lineNumber: 41,
                columnNumber: 7,
            }) + '\n',
        )
        expect(panic).toHaveBeenCalledWith(
            '[worker:metadata-worker] engine.panic',
            expect.objectContaining({ pid: 456, module: 'metadata.rs', lineNumber: 41, columnNumber: 7 }),
        )
    } finally {
        panic.mockRestore()
    }
    const warn = jest.spyOn(console, 'warn').mockImplementation()
    try {
        oldChild.emit('close', exit.exitCode, exit.signalCode)
        expect(warn).toHaveBeenCalledWith(
            '[main:metadata-worker] worker.exited',
            expect.objectContaining({ exitCode: exit.exitCode ?? -1, signal: exit.signalCode ?? 'none' }),
        )
    } finally {
        warn.mockRestore()
    }
    newChild.stdout.write(`${JSON.stringify({ type: 'response', id: replacement.id, ok: true })}\n`)
    await expect(replacement.done).resolves.toMatchObject({ ok: true })

    service.stop()
})

it('correlates a failed request with the scan that issued it on a reused worker', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const service = new SidecarProcessService('metadata-engine')
    const { scanContext } = await import('../../logging/logger')
    const warn = jest.spyOn(console, 'warn').mockImplementation()
    try {
        for (const scanId of [1, 2]) {
            const { id, done } = scanContext.run(scanId, () => service.startRequest('prescan', {}))
            child.stdout.write(
                JSON.stringify({
                    type: 'response',
                    id,
                    ok: false,
                    error: { code: scanId === 1 ? 'BUSY' : 'private', message: 'private' },
                }) + '\n',
            )
            await done
            expect(warn).toHaveBeenLastCalledWith('[main:metadata-worker] worker.request.failed', {
                requestId: id,
                method: 'prescan',
                errorCode: scanId === 1 ? 'BUSY' : 'private',
                scanId,
            })
        }
    } finally {
        warn.mockRestore()
        service.stop()
    }
})

it('reports cooperative scan cancellation without a failure warning', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const service = new SidecarProcessService('metadata-engine')
    const { id, done } = service.startRequest('read_files', {})
    const warn = jest.spyOn(console, 'warn').mockImplementation()
    const info = jest.spyOn(console, 'info').mockImplementation()
    try {
        child.stdout.write(
            JSON.stringify({
                type: 'response',
                id,
                ok: false,
                error: { code: 'CANCELLED', message: 'private' },
            }) + '\n',
        )
        await done
        expect(warn).not.toHaveBeenCalled()
        expect(info).toHaveBeenCalledWith('[main:metadata-worker] worker.request.cancelled', {
            requestId: id,
            method: 'read_files',
            errorCode: 'CANCELLED',
            scanId: null,
        })
    } finally {
        warn.mockRestore()
        info.mockRestore()
        service.stop()
    }
})

it('associates late cache diagnostics with the original successful scan', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const service = new SidecarProcessService('metadata-engine')
    const { scanContext } = await import('../../logging/logger')
    const report = jest.spyOn(console, 'error').mockImplementation()
    try {
        const { id, done } = scanContext.run(27, () => service.startRequest('read_files', {}))
        child.stdout.write(JSON.stringify({ type: 'response', id, ok: true }) + '\n')
        await done
        scanContext.run(28, () =>
            child.stderr.write(
                JSON.stringify({
                    level: 'error',
                    time: 123,
                    requestId: id,
                    event: 'metadata.cover-art.cache-dir-failed',
                }) + '\n',
            ),
        )
        expect(report).toHaveBeenCalledWith('[worker:metadata-worker] metadata.cover-art.cache-dir-failed', {
            requestId: id,
            scanId: 27,
            pid: 123,
        })
    } finally {
        report.mockRestore()
        service.stop()
    }
})

it('keeps structured panic locations separate from raw stderr', async () => {
    const child = worker()
    mockSpawn.mockReturnValueOnce(child)
    const service = new SidecarProcessService('metadata-engine')
    const report = jest.spyOn(console, 'error').mockImplementation()
    const warning = jest.spyOn(console, 'warn').mockImplementation()
    try {
        const { id, done } = service.startRequest('ping', {})
        child.stderr.write(
            JSON.stringify({
                event: 'engine.panic',
                level: 'error',
                time: 123,
                requestId: null,
                module: 'metadata.rs',
                lineNumber: 45,
                columnNumber: 2,
            }) + '\n',
        )
        child.stderr.write('thread panicked at /Users/Private/record.flac\n')
        expect(report).toHaveBeenCalledWith(
            '[worker:metadata-worker] engine.panic',
            expect.objectContaining({ module: 'metadata.rs', lineNumber: 45, columnNumber: 2 }),
        )
        expect(report).toHaveBeenCalledWith('[worker]', expect.stringContaining('/Users/Private'))
        expect(warning).toHaveBeenCalledWith(
            '[main:metadata-worker] worker.stderr.unstructured',
            expect.objectContaining({ category: 'panic' }),
        )
        expect(JSON.stringify(warning.mock.calls)).not.toContain('Private')
        child.stdout.write(JSON.stringify({ type: 'response', id, ok: true }) + '\n')
        await done
    } finally {
        report.mockRestore()
        warning.mockRestore()
        service.stop()
    }
})
