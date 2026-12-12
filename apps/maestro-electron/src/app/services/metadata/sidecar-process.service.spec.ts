import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { SidecarProcessService } from './sidecar-process.service'

const mockSpawn = jest.fn()
jest.mock('child_process', () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }))

const worker = () =>
    Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: jest.fn(),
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
    first.emit('exit', 1, null)
    const response = { type: 'response', id: ping.id, ok: true }
    second.stdout.write(JSON.stringify(response) + '\n')
    await expect(ping.done).resolves.toEqual(response)
    sidecar.stop()
})
