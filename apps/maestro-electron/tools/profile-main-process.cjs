#!/usr/bin/env node

const { spawnSync } = require('node:child_process')
const { join } = require('node:path')
const { z } = require('zod')

const durationSeconds = Number(process.argv[2] ?? 10)

if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Usage: node apps/maestro-electron/tools/profile-main-process.cjs [seconds]')
}

const status = spawnSync(
    process.execPath,
    [join(process.cwd(), 'tools/dev-instance/cli.mjs'), 'dev-status', '--json'],
    { encoding: 'utf8' },
)
if (status.error) throw status.error
if (status.status !== 0) {
    throw new Error(status.stderr?.trim() || 'Could not resolve the development instance')
}
/** @type {Awaited<ReturnType<typeof import('../../../tools/dev-instance/core.mjs').statusDevelopment>>} */
const developmentStatus = JSON.parse(status.stdout)
const inspectorPort = 'bundle' in developmentStatus ? developmentStatus.bundle.inspector : undefined
if (!Number.isSafeInteger(inspectorPort)) throw new Error('No development instance is allocated')
const inspectorUrl = `http://127.0.0.1:${inspectorPort}/json/list`
const requestTimeoutMs = 5_000

const reply = z.object({
    id: z.number().optional(),
    error: z.object({ message: z.string().optional() }).optional(),
    result: z.unknown().optional(),
})
const cpuProfile = z.object({
    startTime: z.number(),
    endTime: z.number(),
    samples: z.array(z.int()).optional(),
    nodes: z.array(
        z.object({
            id: z.int(),
            callFrame: z.object({ functionName: z.string(), url: z.string(), lineNumber: z.int() }),
        }),
    ),
})

async function main() {
    const response = await fetch(inspectorUrl, { signal: AbortSignal.timeout(requestTimeoutMs) })
    if (!response.ok) throw new Error(`Node inspector returned ${response.status}`)

    const targets = await response.json()
    const target = Array.isArray(targets) ? targets[0] : undefined
    const address = target?.webSocketDebuggerUrl
    if (typeof address !== 'string' || !address) throw new Error(`No Node inspector target at ${inspectorUrl}`)

    const socket = new WebSocket(address)
    try {
        await new Promise((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timeout)
                socket.removeEventListener('open', onOpen)
                socket.removeEventListener('error', onDisconnect)
                socket.removeEventListener('close', onDisconnect)
            }
            const onOpen = () => {
                cleanup()
                resolve(undefined)
            }
            const onDisconnect = () => {
                cleanup()
                reject(new Error('Node inspector disconnected while connecting'))
            }
            const timeout = setTimeout(() => {
                cleanup()
                reject(new Error('Node inspector timed out while connecting'))
            }, requestTimeoutMs)

            socket.addEventListener('open', onOpen, { once: true })
            socket.addEventListener('error', onDisconnect, { once: true })
            socket.addEventListener('close', onDisconnect, { once: true })
        })

        let nextId = 0

        /** @param {'Profiler.enable'|'Profiler.start'|'Profiler.stop'} method @returns {Promise<unknown>} */
        function send(method) {
            return new Promise((resolve, reject) => {
                const id = ++nextId
                const cleanup = () => {
                    clearTimeout(timeout)
                    socket.removeEventListener('message', onMessage)
                    socket.removeEventListener('error', onDisconnect)
                    socket.removeEventListener('close', onDisconnect)
                }
                /** @param {MessageEvent} event */
                const onMessage = event => {
                    let message
                    try {
                        message = reply.parse(JSON.parse(event.data))
                    } catch {
                        cleanup()
                        reject(new Error(`Node inspector sent an invalid reply during ${method}`))
                        return
                    }
                    if (message?.id !== id) return

                    cleanup()
                    if (message.error) reject(new Error(message.error.message ?? `${method} failed`))
                    else resolve(message.result ?? {})
                }
                const onDisconnect = () => {
                    cleanup()
                    reject(new Error(`Node inspector disconnected during ${method}`))
                }
                const timeout = setTimeout(() => {
                    cleanup()
                    reject(new Error(`Node inspector timed out during ${method}`))
                }, requestTimeoutMs)

                socket.addEventListener('message', onMessage)
                socket.addEventListener('error', onDisconnect, { once: true })
                socket.addEventListener('close', onDisconnect, { once: true })
                try {
                    socket.send(JSON.stringify({ id, method, params: {} }))
                } catch (error) {
                    cleanup()
                    reject(error)
                }
            })
        }

        await send('Profiler.enable')
        await send('Profiler.start')
        console.error(`Profiling the Electron main process for ${durationSeconds}s. Exercise it now.`)
        await new Promise(resolve => setTimeout(resolve, durationSeconds * 1000))

        const stopped = z.object({ profile: cpuProfile }).safeParse(await send('Profiler.stop'))
        if (!stopped.success) throw new Error('Node inspector returned no valid CPU profile')
        const { profile } = stopped.data

        // Electron omits node.hitCount, so count sampled leaf-node IDs instead.
        /** @type {Map<number, number>} */
        const hitsByNode = new Map()
        for (const nodeId of profile.samples ?? []) {
            hitsByNode.set(nodeId, (hitsByNode.get(nodeId) ?? 0) + 1)
        }

        const hottest = profile.nodes
            .map(node => ({ node, hits: hitsByNode.get(node.id) ?? 0 }))
            .filter(({ node, hits }) => node.callFrame.functionName !== '(idle)' && hits > 0)
            .sort((left, right) => right.hits - left.hits)
            .slice(0, 15)
            .map(({ node, hits }) => ({
                hits,
                function: node.callFrame.functionName || '(anonymous)',
                url: node.callFrame.url,
                line: node.callFrame.lineNumber + 1,
            }))

        console.log(
            JSON.stringify(
                {
                    durationMs: Math.round((profile.endTime - profile.startTime) / 1000),
                    samples: profile.samples?.length ?? 0,
                    hottest,
                },
                null,
                2,
            ),
        )
    } finally {
        socket.close()
    }
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
})
