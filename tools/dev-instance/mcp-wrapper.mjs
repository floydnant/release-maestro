#!/usr/bin/env node

import {
    bundleEnvironment,
    registerDevelopmentHolder,
    removeDevelopmentHolder,
    stopProcessGroup,
    stopProcessTree,
    spawnPackageBinary,
    startHeartbeat,
    heartbeatDevelopmentHolders,
    holderIsLive,
    logDiagnostic,
} from './core.mjs'
import { constants as osConstants } from 'node:os'
import { formatErrorMessage, useColor } from './presentation.mjs'

/** @import {ManagedChild, ProcessHolder} from './core.mjs' */
/** @param {string} message */
const printError = message =>
    process.stderr.write(`${formatErrorMessage(message, { color: useColor(process.stderr) })}\n`)

const server = process.argv[2]
if (!['chrome-devtools', 'playwright'].includes(server)) {
    printError('Usage: mcp-wrapper.mjs <chrome-devtools|playwright>')
    process.exit(2)
}

/** @type {ProcessHolder | undefined} */
let holder
/** @type {ProcessHolder | undefined} */
let childHolder
/** @type {ManagedChild | undefined} */
let child
let stopHeartbeat = () => {}
/** @type {NodeJS.Signals | null} */
let pendingSignal = null
/** @type {NodeJS.Timeout | undefined} */
let startupShutdownTimer
const signalListeners = new Map()
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    const listener = () => {
        pendingSignal ??= signal
        if (child?.pid) {
            void stopProcessTree(child.pid, child.releaseMaestroStartIdentity, signal).catch(() => {})
        } else if (!startupShutdownTimer) {
            startupShutdownTimer = setTimeout(
                () => process.exit(128 + (osConstants.signals[pendingSignal ?? signal] ?? 0)),
                5_000,
            )
            startupShutdownTimer.unref()
        }
    }
    process.on(signal, listener)
    signalListeners.set(signal, listener)
}

try {
    const registered = await registerDevelopmentHolder(`mcp:${server}`)
    holder = registered.holder
    const { allocation } = registered
    const endpoint = `http://127.0.0.1:${allocation.bundle.cdp}`
    const commandArgs =
        server === 'chrome-devtools'
            ? [
                  'exec',
                  'chrome-devtools-mcp',
                  '--browserUrl',
                  endpoint,
                  '--usageStatistics=false',
                  '--memoryDebugging',
              ]
            : ['exec', 'playwright-mcp', '--cdp-endpoint', endpoint]
    const [binary, ...binaryArgs] = commandArgs.slice(1)
    const launched = spawnPackageBinary(binary, binaryArgs, {
        env: { ...process.env, ...bundleEnvironment(allocation.bundle, allocation.appDataPath) },
    })
    child = launched
    /** @type {Promise<{code: number | null, signal: NodeJS.Signals | null, error?: Error}>} */
    const childExit = new Promise(resolve => {
        launched.once('exit', (code, signal) => resolve({ code, signal }))
        launched.once('error', error => resolve({ code: null, signal: null, error }))
    })
    if (child.releaseMaestroIdentityError) throw child.releaseMaestroIdentityError
    if (child.pid && child.releaseMaestroStartIdentity) {
        childHolder = (
            await registerDevelopmentHolder(
                `mcp-child:${server}`,
                child.pid,
                holder.id,
                process.platform !== 'win32',
                child.releaseMaestroStartIdentity,
                allocation,
            )
        ).holder
    }
    if (pendingSignal && child.pid) {
        clearTimeout(startupShutdownTimer)
        startupShutdownTimer = undefined
        void stopProcessTree(child.pid, child.releaseMaestroStartIdentity, pendingSignal).catch(() => {})
    }
    const holderIds = [holder.id, childHolder?.id].filter(id => id !== undefined)
    stopHeartbeat = startHeartbeat(() => heartbeatDevelopmentHolders(holderIds))
    const { code, signal, error } = await childExit
    if (error) throw error
    const exitSignal = pendingSignal ?? signal
    if (exitSignal) {
        const signalNumber = osConstants.signals[exitSignal] ?? 0
        process.exitCode = 128 + signalNumber
    } else {
        process.exitCode = code ?? 1
    }
} catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    printError(`MCP wrapper failed: ${message}`)
    await logDiagnostic('mcp-wrapper-failed', { server, reason: message }).catch(() => {})
    process.exitCode = 1
} finally {
    clearTimeout(startupShutdownTimer)
    stopHeartbeat()
    signalListeners.forEach((listener, signal) => process.off(signal, listener))
    /** @type {unknown} */
    let stopError = null
    if (
        child?.pid &&
        child.exitCode === null &&
        child.signalCode === null &&
        child.releaseMaestroStartIdentity
    ) {
        await stopProcessTree(child.pid, child.releaseMaestroStartIdentity).catch(error => {
            stopError = error
        })
    }
    if (child?.pid && child.releaseMaestroStartIdentity) {
        await stopProcessGroup(child.pid, child.releaseMaestroStartIdentity).catch(error => {
            stopError ??= error
        })
    }
    if (stopError) {
        const message = stopError instanceof Error ? stopError.message : String(stopError)
        printError(`MCP child cleanup failed: ${message}`)
        await logDiagnostic('mcp-child-cleanup-failed', { server, reason: message }).catch(() => {})
        process.exitCode = 1
    }
    if (childHolder && !holderIsLive(childHolder)) {
        await removeDevelopmentHolder(childHolder.id).catch(() => {})
    }
    if (holder) await removeDevelopmentHolder(holder.id).catch(() => {})
}
