import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { appendFile, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { formatLogEvent } from './presentation.mjs'

export const registryVersion = 1
export const manifestVersion = 1
export const defaultGraceMs = 20 * 60 * 1000
const defaultPorts = Object.freeze({ renderer: 4200, cdp: 9222, inspector: 5858 })
const manifestName = '.release-maestro-instance.json'
const lockWaitMs = 60_000
const lockStaleMs = 10_000
const defaultLogLimitBytes = 5 * 1024 * 1024
const retainedLogs = 3
const processInspectionTimeoutMs = 3_000
// Starting Windows PowerShell and its CIM provider can exceed the local process inspection timeout.
const windowsCimTimeoutMs = 15_000

/** @typedef {{renderer: number, cdp: number, inspector: number}} PortBundle */
/**
 * @typedef {{
 *   id: string,
 *   role: string,
 *   pid: number,
 *   startIdentity: string,
 *   heartbeatAt: string,
 *   worktreeId: string,
 *   parentHolderId?: string,
 *   processGroup?: boolean
 * }} ProcessHolder
 */
/** @typedef {Awaited<ReturnType<typeof resolveWorktree>>} Worktree */
/** @typedef {ReturnType<typeof getStatePaths>} StatePaths */
/** @typedef {Pick<ProcessHolder, 'pid' | 'startIdentity'>} ProcessIdentity */
/** @typedef {ProcessIdentity & {depth: number}} ProcessSnapshotEntry */
/** @typedef {{worktreeId: string, worktreeIdentity?: string, path: string, bundle: PortBundle}} AllocationLocation */
/** @typedef {AllocationLocation & {version: number, registryGeneration: number, branch: string}} Manifest */
/**
 * @typedef {AllocationLocation & {
 *   branch: string, generation: number, appDataPath: string, claims: string[], holders: ProcessHolder[],
 *   createdAt: string, updatedAt: string, inactiveSince: string | null, missingSince?: string,
 *   releaseWhenIdle: boolean, wasActive: boolean, unverifiedPorts?: number[]
 * }} DevelopmentAllocation
 */
/**
 * @typedef {AllocationLocation & {
 *   id: string, workflow: string, createdAt: string, appDataPath?: string, claims: string[],
 *   holder: ProcessHolder, childHolder?: ProcessHolder, listenerHolder?: ProcessHolder
 * }} TransientAllocation
 */
/**
 * @typedef {{
 *   version: number, generation: number, allocations: Record<string, DevelopmentAllocation>,
 *   transients: Record<string, TransientAllocation>
 * }} Registry
 */
/** @typedef {import('node:child_process').ChildProcess & {releaseMaestroStartIdentity: string | null, releaseMaestroIdentityError?: unknown}} ManagedChild */
/** @typedef {ProcessIdentity & {path: string, role: string, ports: number[], stoppable: boolean}} UnmanagedProcess */

/** @param {unknown} error */
export const errorCode = error =>
    error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined

/** @param {number} ms */
const sleep = ms => new Promise(done => setTimeout(done, ms))
/** @param {number} value */
const iso = value => new Date(value).toISOString()
const nowMs = () => Date.now()

/** @param {PortBundle} bundle */
export const developmentSlot = bundle => {
    const offsets = [
        bundle.renderer - defaultPorts.renderer,
        bundle.cdp - defaultPorts.cdp,
        bundle.inspector - defaultPorts.inspector,
    ]
    return offsets[0] >= 0 && offsets.every(offset => offset === offsets[0]) ? offsets[0] : null
}

export class InstanceError extends Error {
    /** @param {string} message */
    constructor(message, code = 'INSTANCE_ERROR') {
        super(message)
        this.name = 'InstanceError'
        this.code = code
    }
}

export const getStatePaths = () => {
    const root = resolve(
        process.env['RELEASE_MAESTRO_INSTANCE_STATE_DIR'] ??
            join(homedir(), '.release-maestro', 'dev-instances'),
    )
    return {
        root,
        registry: join(root, 'registry.json'),
        registryBackup: join(root, 'registry.backup.json'),
        registryFailure: join(root, 'registry.recovery-required.json'),
        lock: join(root, 'registry.lock'),
        log: join(root, 'orchestration.jsonl'),
        settings: join(root, 'settings.json'),
    }
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
const runGit = (cwd, args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        timeout: processInspectionTimeoutMs,
    })
    if (result.error || result.status !== 0) {
        throw new InstanceError(`Not a Git worktree: ${cwd}`, 'NOT_A_WORKTREE')
    }
    return result.stdout.trim()
}

/** @param {string} root */
const worktreeIdentityAt = async root => {
    const gitEntry = await stat(join(root, '.git'))
    return `${gitEntry.dev}:${gitEntry.ino}:${gitEntry.birthtimeMs}`
}

export const resolveWorktree = async (cwd = process.cwd()) => {
    const root = await realpath(runGit(cwd, ['rev-parse', '--show-toplevel']))
    const branch = runGit(root, ['branch', '--show-current']) || '(detached)'
    const identity = await worktreeIdentityAt(root)
    return { root, branch, identity, manifestPath: join(root, manifestName) }
}

/** @param {string} output */
export const parseUnixProcessIdentity = output => {
    const [state, ...started] = output.trim().split(/\s+/)
    if (!state || started.length === 0 || /[ZE]/.test(state)) return null
    return started.join(' ')
}

// Node accepts signed 32-bit process IDs. Only positive IDs identify individual processes.
/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isProcessId = value =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647

/** @param {number} pid */
const processExists = pid => {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        if (errorCode(error) === 'ESRCH') return false
        if (errorCode(error) === 'EPERM' || errorCode(error) === 'EACCES') {
            throw new InstanceError(
                `Could not verify process identity for PID ${pid}`,
                'PROCESS_IDENTITY_UNKNOWN',
            )
        }
        throw error
    }
}

/** @param {number} pid */
const processStartIdentity = pid => {
    if (!isProcessId(pid)) return null
    let started = ''
    if (process.platform === 'linux') {
        try {
            const statLine = readFileSync(`/proc/${pid}/stat`, 'utf8')
            const afterName = statLine
                .slice(statLine.lastIndexOf(')') + 2)
                .trim()
                .split(/\s+/)
            if (/[ZX]/.test(afterName[0] ?? '')) return null
            started = afterName[19] ?? ''
        } catch (error) {
            if (errorCode(error) === 'ESRCH') return null
            if (errorCode(error) === 'ENOENT' && !processExists(pid)) return null
            if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') {
                throw new InstanceError(
                    `Could not verify process identity for PID ${pid}`,
                    'PROCESS_IDENTITY_UNKNOWN',
                )
            }
            throw error
        }
    } else if (process.platform === 'win32') {
        const result = spawnSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop).CreationDate.ToUniversalTime().Ticks`,
            ],
            { encoding: 'utf8', windowsHide: true, timeout: windowsCimTimeoutMs },
        )
        if (result.status !== 0) {
            if (!processExists(pid)) return null
            const reason = errorCode(result.error) ?? `PowerShell exit ${result.status}`
            throw new InstanceError(
                `Could not read process start identity for PID ${pid} (${reason})`,
                'PROCESS_IDENTITY_UNKNOWN',
            )
        }
        started = result.stdout.trim()
    } else {
        const result = spawnSync('ps', ['-p', String(pid), '-o', 'state=', '-o', 'lstart='], {
            encoding: 'utf8',
            timeout: processInspectionTimeoutMs,
        })
        if (result.status !== 0) {
            if (!processExists(pid)) return null
            throw new InstanceError(
                `Could not read process start identity for PID ${pid}`,
                'PROCESS_IDENTITY_UNKNOWN',
            )
        }
        const state = result.stdout.trim().split(/\s+/)[0] ?? ''
        if (/[ZE]/.test(state)) return null
        started = parseUnixProcessIdentity(result.stdout) ?? ''
    }
    if (!started && processExists(pid)) {
        throw new InstanceError(
            `Could not read process start identity for PID ${pid}`,
            'PROCESS_IDENTITY_UNKNOWN',
        )
    }
    return started || null
}

export const currentProcessIdentity = () => {
    const startIdentity = processStartIdentity(process.pid)
    if (!startIdentity) throw new InstanceError('Could not determine this process start identity')
    return { pid: process.pid, startIdentity }
}

/** @param {ProcessIdentity} holder */
export const holderIsLive = holder => {
    try {
        return processStartIdentity(holder.pid) === holder.startIdentity
    } catch (error) {
        if (errorCode(error) === 'PROCESS_IDENTITY_UNKNOWN') return true
        throw error
    }
}

/**
 * @template {{id: string, parentHolderId?: string}} T
 * @param {T[]} holders
 */
export const rootProcessHolders = holders => {
    const holderIds = new Set(holders.map(holder => holder.id))
    return holders.filter(holder => !holder.parentHolderId || !holderIds.has(holder.parentHolderId))
}

/** @returns {{pid: number, parentPid: number, startIdentity?: string | null}[]} */
const processTable = () => {
    if (process.platform === 'win32') {
        const result = spawnSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId; StartTicks=[string]$_.CreationDate.ToUniversalTime().Ticks } } | ConvertTo-Json -Compress',
            ],
            { encoding: 'utf8', windowsHide: true, timeout: windowsCimTimeoutMs },
        )
        if (result.status !== 0) throw new InstanceError('Could not read Windows process table')
        const rows = JSON.parse(result.stdout || '[]')
        return (Array.isArray(rows) ? rows : [rows]).map(row => ({
            pid: Number(row.ProcessId),
            parentPid: Number(row.ParentProcessId),
            startIdentity: row.StartTicks,
        }))
    }
    const columns = process.platform === 'darwin' ? 'pid=,ppid=,state=,lstart=' : 'pid=,ppid='
    const result = spawnSync('ps', ['-axo', columns], {
        encoding: 'utf8',
        timeout: processInspectionTimeoutMs,
    })
    if (result.status !== 0) throw new InstanceError('Could not read process table')
    return result.stdout
        .trim()
        .split('\n')
        .map(line => {
            const [pidValue, parentPidValue, state, ...started] = line.trim().split(/\s+/)
            const pid = Number(pidValue)
            const parentPid = Number(parentPidValue)
            return {
                pid,
                parentPid,
                ...(process.platform === 'darwin'
                    ? { startIdentity: parseUnixProcessIdentity(`${state} ${started.join(' ')}`) }
                    : {}),
            }
        })
        .filter(row => Number.isSafeInteger(row.pid) && Number.isSafeInteger(row.parentPid))
}

/** @param {number} rootPid */
export const snapshotProcessTree = rootPid => {
    const rows = processTable()
    const rowsByPid = new Map(rows.map(row => [row.pid, row]))
    /** @type {Map<number, number[]>} */
    const childrenByParent = new Map()
    for (const row of rows) {
        const children = childrenByParent.get(row.parentPid) ?? []
        children.push(row.pid)
        childrenByParent.set(row.parentPid, children)
    }
    /** @type {ProcessSnapshotEntry[]} */
    const result = []
    /**
     * @param {number} pid
     * @param {number} depth
     */
    const visit = (pid, depth) => {
        const record = rowsByPid.get(pid)
        const startIdentity = record?.startIdentity ?? processStartIdentity(pid)
        if (!startIdentity) return
        result.push({ pid, startIdentity, depth })
        for (const childPid of childrenByParent.get(pid) ?? []) visit(childPid, depth + 1)
    }
    visit(rootPid, 0)
    return result.sort((left, right) => right.depth - left.depth)
}

/**
 * @param {ProcessSnapshotEntry[]} snapshot
 * @param {NodeJS.Signals} signal
 */
const signalProcessSnapshot = (snapshot, signal) => {
    for (const processRecord of snapshot) {
        if (processStartIdentity(processRecord.pid) !== processRecord.startIdentity) continue
        try {
            process.kill(processRecord.pid, signal)
        } catch (error) {
            if (errorCode(error) !== 'ESRCH') throw error
        }
    }
}

/** @param {ProcessSnapshotEntry[]} snapshot */
const snapshotHasLiveProcess = snapshot => {
    if (process.platform === 'darwin') {
        const identities = new Map(processTable().map(record => [record.pid, record.startIdentity]))
        return snapshot.some(record => identities.get(record.pid) === record.startIdentity)
    }
    return snapshot.some(record => processStartIdentity(record.pid) === record.startIdentity)
}

/**
 * @param {number} rootPid
 * @param {NodeJS.Signals} signal
 * @param {string | null} expectedStartIdentity
 */
export const signalProcessTree = (rootPid, signal, expectedStartIdentity) => {
    if (!expectedStartIdentity) return
    const snapshot = snapshotProcessTree(rootPid)
    if (
        !snapshot.some(
            processRecord =>
                processRecord.pid === rootPid && processRecord.startIdentity === expectedStartIdentity,
        )
    ) {
        return
    }
    signalProcessSnapshot(snapshot, signal)
}

/**
 * @param {number} rootPid
 * @param {string | null} expectedStartIdentity
 * @param {NodeJS.Signals} [signal]
 */
export const stopProcessTree = async (rootPid, expectedStartIdentity, signal = 'SIGTERM') => {
    if (!expectedStartIdentity) return
    const snapshot = snapshotProcessTree(rootPid)
    if (
        !snapshot.some(
            processRecord =>
                processRecord.pid === rootPid && processRecord.startIdentity === expectedStartIdentity,
        )
    ) {
        return
    }
    const descendants = snapshot.filter(processRecord => processRecord.pid !== rootPid)
    signalProcessSnapshot(descendants, signal)
    if (descendants.length > 0) {
        const naturalExitDeadline = nowMs() + 500
        while (processStartIdentity(rootPid) === expectedStartIdentity && nowMs() < naturalExitDeadline) {
            await sleep(100)
        }
    }
    signalProcessSnapshot(
        snapshot.filter(processRecord => processRecord.pid === rootPid),
        signal,
    )
    const deadline = nowMs() + 5_000
    while (snapshotHasLiveProcess(snapshot) && nowMs() < deadline) {
        await sleep(process.platform === 'win32' ? 500 : 200)
    }
    signalProcessSnapshot(snapshot, 'SIGKILL')
}

/**
 * @param {number} rootPid
 * @param {string | null} expectedStartIdentity
 */
export const stopProcessGroup = async (rootPid, expectedStartIdentity) => {
    if (process.platform === 'win32') {
        if (expectedStartIdentity && processStartIdentity(rootPid) === expectedStartIdentity) {
            spawnSync('taskkill.exe', ['/PID', String(rootPid), '/T', '/F'], {
                encoding: 'utf8',
                windowsHide: true,
            })
        }
        return
    }
    const currentStartIdentity = processStartIdentity(rootPid)
    if (currentStartIdentity && currentStartIdentity !== expectedStartIdentity) return
    /** @param {NodeJS.Signals} signal */
    const signalGroup = signal => {
        try {
            process.kill(-rootPid, signal)
            return true
        } catch (error) {
            if (errorCode(error) !== 'ESRCH') throw error
            return false
        }
    }
    if (!signalGroup('SIGTERM')) return
    const deadline = nowMs() + 250
    while (nowMs() < deadline) {
        try {
            process.kill(-rootPid, 0)
        } catch (error) {
            if (errorCode(error) === 'ESRCH') return
            if (errorCode(error) !== 'EPERM') throw error
        }
        await sleep(50)
    }
    signalGroup('SIGKILL')
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isPort = value =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1024 && value <= 65535
/** @param {unknown} value */
const isTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
/**
 * @param {unknown} value
 * @returns {value is PortBundle}
 */
const isBundle = value =>
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    isPort(value.renderer) &&
    isPort(value.cdp) &&
    isPort(value.inspector) &&
    new Set([value.renderer, value.cdp, value.inspector]).size === 3

/**
 * @param {unknown} value
 * @returns {Manifest}
 */
const parseManifest = value => {
    if (
        !isRecord(value) ||
        value.version !== manifestVersion ||
        typeof value.worktreeId !== 'string' ||
        typeof value.registryGeneration !== 'number' ||
        !Number.isSafeInteger(value.registryGeneration) ||
        value.registryGeneration < 0 ||
        typeof value.path !== 'string' ||
        (value.worktreeIdentity !== undefined && typeof value.worktreeIdentity !== 'string') ||
        typeof value.branch !== 'string' ||
        !isBundle(value.bundle)
    ) {
        throw new InstanceError('Invalid worktree manifest', 'CORRUPT_MANIFEST')
    }
    return /** @type {Manifest} */ (value)
}

/** @returns {Registry} */
const emptyRegistry = () => ({
    version: registryVersion,
    generation: 0,
    allocations: {},
    transients: {},
})

/**
 * @param {unknown} value
 * @returns {ProcessHolder}
 */
const parseHolder = value => {
    if (
        !isRecord(value) ||
        typeof value.id !== 'string' ||
        typeof value.role !== 'string' ||
        !isProcessId(value.pid) ||
        typeof value.startIdentity !== 'string' ||
        !isTimestamp(value.heartbeatAt) ||
        typeof value.worktreeId !== 'string' ||
        (value.parentHolderId !== undefined && typeof value.parentHolderId !== 'string')
    ) {
        throw new InstanceError('Invalid holder', 'CORRUPT_REGISTRY')
    }
    if (value.processGroup !== undefined && typeof value.processGroup !== 'boolean') {
        throw new InstanceError('Invalid holder process group', 'CORRUPT_REGISTRY')
    }
    return /** @type {ProcessHolder} */ (value)
}

/**
 * @param {unknown} value
 * @returns {DevelopmentAllocation}
 */
const parseAllocation = value => {
    if (
        !isRecord(value) ||
        typeof value.worktreeId !== 'string' ||
        typeof value.path !== 'string' ||
        (value.worktreeIdentity !== undefined && typeof value.worktreeIdentity !== 'string') ||
        typeof value.branch !== 'string' ||
        !isTimestamp(value.createdAt) ||
        !isTimestamp(value.updatedAt) ||
        typeof value.generation !== 'number' ||
        !Number.isSafeInteger(value.generation) ||
        value.generation < 0 ||
        !isBundle(value.bundle) ||
        typeof value.appDataPath !== 'string' ||
        !Array.isArray(value.holders) ||
        !Array.isArray(value.claims) ||
        !value.claims.every(claim => typeof claim === 'string') ||
        !(value.inactiveSince === null || isTimestamp(value.inactiveSince)) ||
        (value.missingSince !== undefined && !isTimestamp(value.missingSince)) ||
        typeof value.releaseWhenIdle !== 'boolean' ||
        typeof value.wasActive !== 'boolean' ||
        !value.holders.every(holder => {
            try {
                parseHolder(holder)
                return true
            } catch {
                return false
            }
        })
    ) {
        throw new InstanceError('Invalid allocation', 'CORRUPT_REGISTRY')
    }
    const ports = Object.values(value.bundle)
    if (
        value.unverifiedPorts !== undefined &&
        (!Array.isArray(value.unverifiedPorts) || !value.unverifiedPorts.every(port => ports.includes(port)))
    ) {
        throw new InstanceError('Invalid allocation', 'CORRUPT_REGISTRY')
    }
    return /** @type {DevelopmentAllocation} */ (value)
}

/**
 * @param {unknown} value
 * @returns {TransientAllocation}
 */
const parseTransient = value => {
    if (
        !isRecord(value) ||
        typeof value.id !== 'string' ||
        typeof value.worktreeId !== 'string' ||
        (value.worktreeIdentity !== undefined && typeof value.worktreeIdentity !== 'string') ||
        typeof value.workflow !== 'string' ||
        typeof value.path !== 'string' ||
        !isTimestamp(value.createdAt) ||
        !isBundle(value.bundle) ||
        !Array.isArray(value.claims) ||
        !value.claims.every(claim => typeof claim === 'string') ||
        (value.appDataPath !== undefined && typeof value.appDataPath !== 'string') ||
        !isRecord(value.holder)
    ) {
        throw new InstanceError('Invalid transient allocation', 'CORRUPT_REGISTRY')
    }
    parseHolder(value.holder)
    if (value.childHolder !== undefined) parseHolder(value.childHolder)
    if (value.listenerHolder !== undefined) parseHolder(value.listenerHolder)
    return /** @type {TransientAllocation} */ (value)
}

/**
 * @param {unknown} value
 * @returns {Registry}
 */
const parseRegistry = value => {
    if (
        !isRecord(value) ||
        value.version !== registryVersion ||
        typeof value.generation !== 'number' ||
        !Number.isSafeInteger(value.generation) ||
        value.generation < 0 ||
        !isRecord(value.allocations) ||
        !isRecord(value.transients)
    ) {
        throw new InstanceError('Invalid instance registry', 'CORRUPT_REGISTRY')
    }
    Object.entries(value.allocations).forEach(([id, entry]) => {
        const allocation = parseAllocation(entry)
        if (allocation.worktreeId !== id)
            throw new InstanceError('Allocation key mismatch', 'CORRUPT_REGISTRY')
    })
    Object.entries(value.transients).forEach(([id, entry]) => {
        const transient = parseTransient(entry)
        if (
            transient.id !== id ||
            transient.holder.worktreeId !== transient.worktreeId ||
            (transient.childHolder && transient.childHolder.worktreeId !== transient.worktreeId) ||
            (transient.listenerHolder && transient.listenerHolder.worktreeId !== transient.worktreeId)
        ) {
            throw new InstanceError('Transient key mismatch', 'CORRUPT_REGISTRY')
        }
    })
    return /** @type {Registry} */ (value)
}

/**
 * @param {string} path
 * @returns {Promise<unknown>}
 */
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))

/** @param {string} path */
const quarantine = async path => {
    if (!existsSync(path)) return null
    const quarantined = `${path}.corrupt-${Date.now()}-${randomUUID()}`
    await rename(path, quarantined)
    return quarantined
}

/**
 * @param {string} path
 * @param {unknown} value
 */
const atomicWriteJson = async (path, value) => {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
    const handle = await open(temporary, 'wx', 0o600)
    try {
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`)
        await handle.sync()
    } finally {
        await handle.close()
    }
    await rename(temporary, path)
}

const configuredLockWaitMs = () => {
    const value = process.env['RELEASE_MAESTRO_INSTANCE_LOCK_WAIT_MS']
    if (value === undefined) return lockWaitMs
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new InstanceError('RELEASE_MAESTRO_INSTANCE_LOCK_WAIT_MS must be a non-negative integer')
    }
    return parsed
}

/** @param {string} lock */
const readLockOwner = async lock => {
    let value
    try {
        value = await readJson(join(lock, 'owner.json'))
    } catch (error) {
        if (errorCode(error) === 'ENOENT' || error instanceof SyntaxError) return null
        throw error
    }
    if (!isRecord(value) || !isProcessId(value.pid) || typeof value.startIdentity !== 'string') return null
    // A corrupt token cannot name a recovery directory, but the process may still own the lock.
    const token =
        typeof value.token === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.token)
            ? value.token
            : undefined
    return { token, pid: value.pid, startIdentity: value.startIdentity }
}

/**
 * @param {StatePaths} paths
 * @returns {Promise<() => Promise<void>>}
 */
const acquireLock = async (paths, deadline = nowMs() + configuredLockWaitMs()) => {
    await mkdir(paths.root, { recursive: true })
    const owner = { token: randomUUID(), ...currentProcessIdentity(), acquiredAt: iso(nowMs()) }
    for (;;) {
        try {
            await mkdir(paths.lock)
            await atomicWriteJson(join(paths.lock, 'owner.json'), owner)
            return async () => {
                try {
                    const current = await readLockOwner(paths.lock)
                    if (current?.token === owner.token) {
                        await rm(paths.lock, { recursive: true, force: true })
                    }
                } catch (error) {
                    if (errorCode(error) !== 'ENOENT') throw error
                }
            }
        } catch (error) {
            if (errorCode(error) !== 'EEXIST') throw error
        }

        const staleOwner = await readLockOwner(paths.lock)
        let lockStat
        try {
            lockStat = await stat(paths.lock)
        } catch (error) {
            if (errorCode(error) === 'ENOENT') continue
            throw error
        }
        const ownerIsDead = staleOwner && processStartIdentity(staleOwner.pid) !== staleOwner.startIdentity
        const corruptAndStale = !staleOwner && nowMs() - lockStat.mtimeMs >= lockStaleMs
        if (ownerIsDead || corruptAndStale) {
            const observed = staleOwner?.token ?? `${lockStat.dev}-${lockStat.ino}`
            const recovery = `${paths.lock}.recover-${observed}`
            try {
                // A recovery can itself be interrupted. Apply the same owner checks and wait deadline.
                const releaseRecovery = await acquireLock({ ...paths, lock: recovery }, deadline)
                try {
                    const current = await readLockOwner(paths.lock)
                    const currentStat = await stat(paths.lock).catch(() => null)
                    const unchanged =
                        currentStat?.dev === lockStat.dev &&
                        currentStat.ino === lockStat.ino &&
                        current?.token === staleOwner?.token &&
                        current?.pid === staleOwner?.pid &&
                        current?.startIdentity === staleOwner?.startIdentity
                    if (unchanged) {
                        await rename(paths.lock, join(recovery, 'stale-lock'))
                    }
                } finally {
                    await releaseRecovery()
                }
                continue
            } catch (error) {
                if (errorCode(error) !== 'EEXIST' && errorCode(error) !== 'ENOENT') throw error
            }
        }
        if (nowMs() >= deadline) {
            throw new InstanceError(
                `Timed out waiting for instance registry lock at ${paths.lock}`,
                'LOCK_TIMEOUT',
            )
        }
        await sleep(50 + Math.floor(Math.random() * 25))
    }
}

/** @param {string} path */
const readRegistryCopy = async path => {
    try {
        return parseRegistry(await readJson(path))
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return null
        if (error instanceof SyntaxError || errorCode(error) === 'CORRUPT_REGISTRY') {
            await quarantine(path)
            return null
        }
        throw error
    }
}

/** @param {StatePaths} paths */
const readRegistry = async paths => {
    if (existsSync(paths.registryFailure)) {
        throw new InstanceError(
            `No valid instance registry copy remains. Stop live processes, inspect the quarantined state, then run make dev-recover to reset it. Recovery marker: ${paths.registryFailure}.`,
            'REGISTRY_UNRECOVERABLE',
        )
    }
    const hadRegistryCopy = existsSync(paths.registry) || existsSync(paths.registryBackup)
    const [primary, backup] = await Promise.all([
        readRegistryCopy(paths.registry),
        readRegistryCopy(paths.registryBackup),
    ])
    if (primary && (!backup || primary.generation >= backup.generation)) return primary
    if (backup) return backup
    if (hadRegistryCopy) {
        await atomicWriteJson(paths.registryFailure, { detectedAt: iso(nowMs()) })
        throw new InstanceError(
            `No valid instance registry copy remains. Stop live processes, inspect the quarantined state, then run make dev-recover to reset it. Recovery marker: ${paths.registryFailure}.`,
            'REGISTRY_UNRECOVERABLE',
        )
    }
    return emptyRegistry()
}

export const recoverRegistry = async () => {
    const paths = getStatePaths()
    const releaseLock = await acquireLock(paths)
    try {
        if (!existsSync(paths.registryFailure)) return { recovered: false }
        await appendEvent(paths, 'registry-recovery-confirmed', { marker: paths.registryFailure })
        await rm(paths.registryFailure)
        return { recovered: true }
    } finally {
        await releaseLock()
    }
}

/** @param {string} path */
const rotateLog = async path => {
    const configuredLimit = Number(
        process.env['RELEASE_MAESTRO_INSTANCE_LOG_LIMIT_BYTES'] ?? defaultLogLimitBytes,
    )
    const logLimitBytes =
        Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : defaultLogLimitBytes
    try {
        if ((await stat(path)).size < logLimitBytes) return
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return
        throw error
    }
    await rm(`${path}.${retainedLogs}`, { force: true })
    for (let index = retainedLogs; index >= 1; index -= 1) {
        const source = index === 1 ? path : `${path}.${index - 1}`
        const target = `${path}.${index}`
        try {
            await rename(source, target)
        } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error
        }
    }
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
const redact = value => {
    if (typeof value === 'string') {
        return value
            .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, '$1[redacted]')
            .replace(/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]+\b/g, '[redacted]')
    }
    if (Array.isArray(value)) return value.map(redact)
    if (!isRecord(value)) return value
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
            key,
            /token|secret|password|environment|arguments|command/i.test(key) ? '[redacted]' : redact(item),
        ]),
    )
}

/**
 * @param {StatePaths} paths
 * @param {string} event
 * @param {Record<string, unknown>} [details]
 */
const appendEvent = async (paths, event, details = {}) => {
    await mkdir(paths.root, { recursive: true })
    await rotateLog(paths.log)
    const entry = redact({ at: iso(nowMs()), event, ...details })
    await appendFile(paths.log, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}

/**
 * @param {string} event
 * @param {Record<string, unknown>} [details]
 */
export const logDiagnostic = async (event, details = {}) => {
    const paths = getStatePaths()
    const releaseLock = await acquireLock(paths)
    try {
        await appendEvent(paths, event, details)
    } finally {
        await releaseLock()
    }
}

/** @param {string} path */
const canonicalizePath = async path => {
    let cursor = resolve(path)
    /** @type {string[]} */
    const tail = []
    for (;;) {
        try {
            const existing = await realpath(cursor)
            const canonical = join(existing, ...tail.reverse())
            return process.platform === 'win32' ? canonical.toLowerCase() : canonical
        } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error
            const parent = dirname(cursor)
            if (parent === cursor) {
                const canonical = resolve(path)
                return process.platform === 'win32' ? canonical.toLowerCase() : canonical
            }
            tail.push(basename(cursor))
            cursor = parent
        }
    }
}

/**
 * @param {string} left
 * @param {string} right
 */
const sameCanonicalPath = (left, right) =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right

/** @param {Worktree} worktree */
const appDataFor = worktree =>
    canonicalizePath(process.env['RELEASE_MAESTRO_APP_DATA_DIR'] ?? join(worktree.root, '.app-data.dev'))

/** @param {DevelopmentAllocation} allocation */
const allocationState = (allocation, at = nowMs(), graceMs = defaultGraceMs) => {
    if (allocation.holders.length > 0) return 'active'
    if (allocation.unverifiedPorts?.length) return 'unverified-listener'
    if (allocation.inactiveSince) {
        return at - Date.parse(allocation.inactiveSince) >= graceMs ? 'expired' : 'inactive'
    }
    return 'reserved'
}

/** @param {ProcessHolder[]} holders */
const holdersHealth = holders =>
    holders.every(holder => nowMs() - Date.parse(holder.heartbeatAt) < 60_000) ? 'healthy' : 'degraded'

/** @param {DevelopmentAllocation} allocation */
const describeDevelopmentAllocation = allocation => ({
    ...allocation,
    state: allocationState(allocation, nowMs(), configuredGraceMs()),
    ...(allocation.inactiveSince
        ? { expiresAt: iso(Date.parse(allocation.inactiveSince) + configuredGraceMs()) }
        : {}),
    health: allocation.unverifiedPorts?.length ? 'degraded' : holdersHealth(allocation.holders),
    ...(allocation.unverifiedPorts?.length
        ? {
              unverifiedListeners: allocation.unverifiedPorts.map(port => ({
                  port,
                  pids: listenerPids(port),
              })),
          }
        : {}),
    ageMs: nowMs() - Date.parse(allocation.createdAt),
    slot: developmentSlot(allocation.bundle),
})

// Discover bypasses of the supervisor without adopting arbitrary processes as holders.
// A listener's cwd is useful for diagnostics; only an exact local Nx serve command is stoppable.
/**
 * @param {Worktree | null} worktree
 * @param {ReturnType<typeof describeInstances>} instances
 */
const discoverUnmanagedProcesses = async (worktree, instances) => {
    try {
        return await readUnmanagedProcesses(worktree, instances)
    } catch {
        // Discovery is advisory. Keep registered status and shutdown usable when a probe fails.
        return { unmanagedProcesses: [], processDiscovery: 'unavailable' }
    }
}

/**
 * @param {Worktree | null} worktree
 * @param {ReturnType<typeof describeInstances>} instances
 */
const readUnmanagedProcesses = async (worktree, instances) => {
    if (process.platform === 'win32') return { unmanagedProcesses: [], processDiscovery: 'unsupported' }
    const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
    const listeners = spawnSync(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], {
        encoding: 'utf8',
        timeout: 3_000,
    })
    const commands = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8', timeout: 3_000 })
    if (listeners.error || commands.error || commands.status !== 0 || (listeners.status ?? 2) > 1) {
        return { unmanagedProcesses: [], processDiscovery: 'unavailable' }
    }
    /** @type {Map<number, Set<number>>} */
    const portsByPid = new Map()
    let pid
    for (const line of listeners.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        if (line.startsWith('n') && pid) {
            const port = Number(line.match(/:(\d+)$/)?.[1])
            if (!Number.isSafeInteger(port)) continue
            const ports = portsByPid.get(pid) ?? new Set()
            ports.add(port)
            portsByPid.set(pid, ports)
        }
    }
    /** @type {Map<number, {command: string, target: string}>} */
    const nxCommands = new Map()
    for (const line of commands.stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/)
        if (!match) continue
        const invocation = match[2].match(/(?:^|\/)nx\.js\s+(serve|serve-internal|run)\s+(\S+)(?:\s|$)/)
        if (!invocation) continue
        const target =
            invocation[1] === 'run'
                ? invocation[2].split(':').slice(0, 2).join(':')
                : `${invocation[2]}:${invocation[1]}`
        if (
            ['maestro-renderer:serve', 'maestro-electron:serve', 'maestro-electron:serve-internal'].includes(
                target,
            )
        )
            nxCommands.set(Number(match[1]), {
                command: match[2],
                target,
            })
    }
    const rows = processTable()
    const parents = new Map(rows.map(row => [row.pid, row.parentPid]))
    const managed = new Set(instances.flatMap(instance => instance.holders.map(holder => holder.pid)))
    /** @param {number | undefined} candidate */
    const isManaged = candidate => {
        const visited = new Set()
        while (candidate && !visited.has(candidate)) {
            if (managed.has(candidate)) return true
            visited.add(candidate)
            candidate = parents.get(candidate)
        }
        return false
    }
    const candidates = [...new Set([...portsByPid.keys(), ...nxCommands.keys()])].filter(
        candidate => !isManaged(candidate),
    )
    if (!candidates.length) return { unmanagedProcesses: [], processDiscovery: 'available' }
    // Capture identities before reading cwd, then verify again before publishing the snapshot.
    const identities = new Map(candidates.map(candidate => [candidate, processStartIdentity(candidate)]))
    // Bracket command evidence with identity checks so PID reuse cannot confer stale ownership.
    /** @type {Map<number, string>} */
    const verifiedCommands = new Map()
    const nxPids = candidates.filter(candidate => nxCommands.has(candidate))
    if (nxPids.length) {
        const verification = spawnSync('ps', ['-p', nxPids.join(','), '-o', 'pid=,args='], {
            encoding: 'utf8',
            timeout: processInspectionTimeoutMs,
        })
        if (verification.error || (verification.status ?? 2) > 1) {
            return { unmanagedProcesses: [], processDiscovery: 'unavailable' }
        }
        for (const line of verification.stdout.split('\n')) {
            const match = line.trim().match(/^(\d+)\s+(.+)$/)
            if (match) verifiedCommands.set(Number(match[1]), match[2])
        }
    }
    const directories = spawnSync(lsof, ['-a', '-p', candidates.join(','), '-d', 'cwd', '-Fn'], {
        encoding: 'utf8',
        timeout: 3_000,
    })
    if (directories.error || (directories.status ?? 2) > 1)
        return { unmanagedProcesses: [], processDiscovery: 'unavailable' }
    const roots = runGit(worktree?.root ?? process.cwd(), ['worktree', 'list', '--porcelain'])
    const paths = new Set([...(worktree ? [worktree.root] : []), ...instances.map(instance => instance.path)])
    for (const line of roots.split('\n')) {
        if (line.startsWith('worktree ')) paths.add(await canonicalizePath(line.slice(9)))
    }
    const unmanagedProcesses = []
    for (const line of directories.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        if (!pid || !line.startsWith('n') || !paths.has(line.slice(1))) continue
        const path = line.slice(1)
        const startIdentity = identities.get(pid)
        if (!startIdentity || !holderIsLive({ pid, startIdentity })) continue
        const candidate = nxCommands.get(pid)
        const nx = candidate && verifiedCommands.get(pid) === candidate.command ? candidate : null
        const script = nx?.command.match(/^\S+(?:\s+--\S+)*\s+(.+?\/node_modules\/.+?\/nx\.js)\s/)
        const scriptRoot = script?.[1].slice(0, script[1].indexOf('/node_modules/'))
        const localNx = nx && scriptRoot && (await canonicalizePath(scriptRoot)) === path
        unmanagedProcesses.push({
            pid,
            startIdentity,
            path,
            role: localNx ? `unmanaged-nx:${nx.target}` : 'unmanaged-listener',
            ports: [...(portsByPid.get(pid) ?? [])].sort((a, b) => a - b),
            stoppable: Boolean(localNx),
        })
    }
    return { unmanagedProcesses, processDiscovery: 'available' }
}

/** @param {Pick<ProcessHolder, 'role'>} holder */
const isDevelopmentHolder = holder => ['dev-supervisor', 'dev-renderer', 'dev-electron'].includes(holder.role)

/** @param {Registry} registry */
const activeClaims = registry => {
    const claims = []
    for (const allocation of Object.values(registry.allocations)) {
        const developmentHolders = allocation.holders.filter(isDevelopmentHolder)
        for (const resource of allocation.claims) {
            const holders = resource.startsWith('electron-development-bundle:')
                ? developmentHolders
                : allocation.holders
            if (holders.length === 0 && !allocation.unverifiedPorts?.length) continue
            claims.push({
                resource,
                workflow: 'dev',
                worktreeId: allocation.worktreeId,
                path: allocation.path,
                holders,
                unverifiedPorts: allocation.unverifiedPorts ?? [],
                startedAt: allocation.createdAt,
            })
        }
    }
    for (const transient of Object.values(registry.transients)) {
        for (const resource of transient.claims) {
            claims.push({
                resource,
                workflow: transient.workflow,
                worktreeId: transient.worktreeId,
                path: transient.path,
                holders: [transient.listenerHolder, transient.childHolder, transient.holder].filter(
                    holder => holder !== undefined,
                ),
                startedAt: transient.createdAt,
            })
        }
    }
    return claims
}

/** @param {ReturnType<typeof activeClaims>[number]} conflict */
const describeConflict = conflict => {
    const holder = conflict.holders[0]
    if (!holder) {
        return (
            `Resource ${conflict.resource} remains claimed by unverified listeners on ports ` +
            `${conflict.unverifiedPorts?.join(', ')} in ${conflict.path}. Stop those listeners manually before retrying.`
        )
    }
    return (
        `Resource ${conflict.resource} is held by ${conflict.workflow} in ${conflict.path} ` +
        `(worktree ${conflict.worktreeId}, PID ${holder.pid}, process start ${holder.startIdentity}, since ${conflict.startedAt}).`
    )
}

/**
 * @param {Registry} registry
 * @param {string[]} claims
 * @param {string} worktreeId
 * @param {string | null} [allowedWorkflow]
 */
const assertClaimsAvailable = (registry, claims, worktreeId, allowedWorkflow = null) => {
    const conflict = activeClaims(registry).find(
        active =>
            claims.includes(active.resource) &&
            !(
                active.worktreeId === worktreeId &&
                allowedWorkflow !== null &&
                active.workflow === allowedWorkflow
            ),
    )
    if (conflict) throw new InstanceError(describeConflict(conflict), 'RESOURCE_CONFLICT')
}

/** @param {DevelopmentAllocation} allocation */
const checkoutPathIsStale = async allocation => {
    try {
        if (!allocation.worktreeIdentity) {
            await stat(allocation.path)
            return false
        }
        return (await worktreeIdentityAt(allocation.path)) !== allocation.worktreeIdentity
    } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return true
        // An unreadable checkout is not proof that its owner left.
        return false
    }
}

/** @param {Registry} registry */
const reconcileRegistry = async (registry, at = nowMs(), graceMs = configuredGraceMs()) => {
    const processIdentities =
        process.platform === 'darwin'
            ? new Map(processTable().map(row => [row.pid, row.startIdentity]))
            : null
    /** @param {ProcessHolder} holder */
    const isLive = holder =>
        processIdentities?.get(holder.pid)
            ? processIdentities.get(holder.pid) === holder.startIdentity
            : holderIsLive(holder)
    for (const allocation of Object.values(registry.allocations)) {
        const locationStale = await checkoutPathIsStale(allocation)
        const hadDevelopmentHolder = allocation.holders.some(isDevelopmentHolder)
        allocation.holders = allocation.holders.filter(isLive)
        const lostDevelopmentHolder = hadDevelopmentHolder && !allocation.holders.some(isDevelopmentHolder)
        allocation.unverifiedPorts = await unverifiedDevelopmentPorts(allocation, lostDevelopmentHolder)
        if (locationStale && allocation.holders.length === 0 && !allocation.unverifiedPorts.length) {
            allocation.missingSince ??= iso(at)
            if (at - Date.parse(allocation.missingSince) >= graceMs) {
                delete registry.allocations[allocation.worktreeId]
                continue
            }
        } else {
            delete allocation.missingSince
        }
        if (allocation.unverifiedPorts.length) allocation.inactiveSince = null
        if (
            allocation.holders.length === 0 &&
            allocation.wasActive &&
            !allocation.inactiveSince &&
            !allocation.unverifiedPorts.length
        ) {
            allocation.inactiveSince = iso(at)
        }
        if (allocation.holders.length > 0) {
            allocation.wasActive = true
            allocation.inactiveSince = null
        }
        if (
            allocation.releaseWhenIdle &&
            allocation.holders.length === 0 &&
            !allocation.unverifiedPorts.length
        ) {
            delete registry.allocations[allocation.worktreeId]
            continue
        }
        if (allocationState(allocation, at, graceMs) === 'expired') {
            delete registry.allocations[allocation.worktreeId]
        }
    }
    for (const [id, transient] of Object.entries(registry.transients)) {
        const wrapperIsLive = isLive(transient.holder)
        const childIsLive = transient.childHolder ? isLive(transient.childHolder) : false
        const listenerIsLive = transient.listenerHolder ? isLive(transient.listenerHolder) : false
        if (
            !wrapperIsLive &&
            !childIsLive &&
            !listenerIsLive &&
            !(await portIsOccupied(transient.bundle.renderer))
        ) {
            delete registry.transients[id]
        } else {
            if (!childIsLive) delete transient.childHolder
            if (!listenerIsLive) delete transient.listenerHolder
        }
    }
    return registry
}

const configuredGraceMs = () => {
    /** @type {unknown} */
    let value = process.env['RELEASE_MAESTRO_INSTANCE_GRACE_MS']
    if (value === undefined) {
        const settingsPath = getStatePaths().settings
        if (existsSync(settingsPath)) {
            let settings
            try {
                settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
            } catch {
                throw new InstanceError(`${settingsPath} must contain valid JSON`, 'INVALID_CONFIG')
            }
            if (!isRecord(settings) || Object.keys(settings).some(key => key !== 'graceMs')) {
                throw new InstanceError(`${settingsPath} must contain only graceMs`, 'INVALID_CONFIG')
            }
            value = settings.graceMs
        }
    }
    if (value === undefined) return defaultGraceMs
    const parsed = Number(value)
    if (
        !['string', 'number'].includes(typeof value) ||
        (typeof value === 'string' && !/^\d+$/.test(value)) ||
        !Number.isSafeInteger(parsed) ||
        parsed < 0
    ) {
        throw new InstanceError('graceMs must be a non-negative integer', 'INVALID_CONFIG')
    }
    return parsed
}

/**
 * @template T
 * @param {(registry: Registry, paths: StatePaths) => Promise<T>} action
 */
const withRegistry = async action => {
    const paths = getStatePaths()
    const releaseLock = await acquireLock(paths)
    try {
        const registry = await reconcileRegistry(await readRegistry(paths))
        const result = await action(registry, paths)
        registry.generation += 1
        await atomicWriteJson(paths.registryBackup, registry)
        await atomicWriteJson(paths.registry, registry)
        return result
    } finally {
        await releaseLock()
    }
}

/** @param {unknown} source */
export const reconcileInstances = async source => {
    const worktree = await resolveWorktree()
    await withRegistry(async (registry, paths) => {
        await appendEvent(paths, 'session-start-reconciled', {
            path: worktree.root,
            source: typeof source === 'string' ? source : 'unknown',
            allocations: Object.keys(registry.allocations).length,
            transients: Object.keys(registry.transients).length,
        })
    })
}

/** @param {Worktree} worktree */
const readManifest = async worktree => {
    try {
        return parseManifest(await readJson(worktree.manifestPath))
    } catch (error) {
        if (errorCode(error) === 'ENOENT') return null
        if (error instanceof SyntaxError || errorCode(error) === 'CORRUPT_MANIFEST') {
            await quarantine(worktree.manifestPath)
            return null
        }
        throw error
    }
}

/**
 * @param {Worktree} worktree
 * @param {DevelopmentAllocation} allocation
 * @param {number} generation
 */
const writeManifest = async (worktree, allocation, generation) =>
    atomicWriteJson(worktree.manifestPath, {
        version: manifestVersion,
        worktreeId: allocation.worktreeId,
        registryGeneration: generation,
        path: worktree.root,
        worktreeIdentity: worktree.identity,
        branch: worktree.branch,
        bundle: allocation.bundle,
    })

const manualBundle = () => {
    const values = [
        process.env['RELEASE_MAESTRO_RENDERER_PORT'],
        process.env['RELEASE_MAESTRO_CDP_PORT'],
        process.env['RELEASE_MAESTRO_INSPECTOR_PORT'],
    ]
    const supplied = values.filter(value => value !== undefined).length
    if (supplied === 0) return null
    if (supplied !== values.length) {
        throw new InstanceError(
            'Manual port configuration requires RELEASE_MAESTRO_RENDERER_PORT, RELEASE_MAESTRO_CDP_PORT, and RELEASE_MAESTRO_INSPECTOR_PORT together.',
            'PARTIAL_BUNDLE',
        )
    }
    const bundle = { renderer: Number(values[0]), cdp: Number(values[1]), inspector: Number(values[2]) }
    if (!isBundle(bundle) || new Set(Object.values(bundle)).size !== 3) {
        throw new InstanceError(
            'Manual ports must be three distinct integers from 1024 through 65535.',
            'INVALID_BUNDLE',
        )
    }
    return bundle
}

/**
 * @param {number} port
 * @param {string} host
 * @returns {Promise<boolean>}
 */
const canBind = (port, host) =>
    new Promise(resolvePromise => {
        const server = net.createServer()
        server.unref()
        server.once('error', error => resolvePromise(errorCode(error) === 'EADDRNOTAVAIL'))
        server.listen({ port, host, exclusive: true, ipv6Only: host.includes(':') }, () =>
            server.close(() => resolvePromise(true)),
        )
    })

/** @param {number} port */
export const portIsAvailable = async port =>
    (await canBind(port, '127.0.0.1')) &&
    (await canBind(port, '::1')) &&
    (await canBind(port, '0.0.0.0')) &&
    (await canBind(port, '::'))

/** @param {PortBundle} bundle */
const bundleIsAvailable = async bundle => {
    for (const port of Object.values(bundle)) {
        if (!(await portIsAvailable(port))) return false
    }
    return true
}

/** @param {number} port */
const listenerPids = port => {
    if (process.platform === 'win32') {
        const result = spawnSync('netstat.exe', ['-ano', '-p', 'tcp'], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: processInspectionTimeoutMs,
        })
        if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return []
        return result.stdout
            .split('\n')
            .map(line => line.trim().split(/\s+/))
            .filter(parts => parts.length >= 5 && parts[1]?.endsWith(`:${port}`) && parts[3] === 'LISTENING')
            .map(parts => Number(parts[4]))
            .filter(Number.isSafeInteger)
    }
    const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
    const result = spawnSync(lsof, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], {
        encoding: 'utf8',
        timeout: processInspectionTimeoutMs,
    })
    if (errorCode(result.error) === 'ENOENT' && process.platform === 'linux') {
        const hexPort = port.toString(16).toUpperCase().padStart(4, '0')
        const socketInodes = new Set()
        for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
            try {
                for (const line of readFileSync(table, 'utf8').trim().split('\n').slice(1)) {
                    const fields = line.trim().split(/\s+/)
                    if (fields[1]?.endsWith(`:${hexPort}`) && fields[3] === '0A' && fields[9]) {
                        socketInodes.add(fields[9])
                    }
                }
            } catch {}
        }
        if (socketInodes.size === 0) return []
        const pids = []
        for (const entry of readdirSync('/proc', { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
            try {
                const ownsSocket = readdirSync(`/proc/${entry.name}/fd`).some(fd => {
                    try {
                        const target = readlinkSync(`/proc/${entry.name}/fd/${fd}`)
                        const match = /^socket:\[(\d+)]$/.exec(target)
                        return match ? socketInodes.has(match[1]) : false
                    } catch {
                        return false
                    }
                })
                if (ownsSocket) pids.push(Number(entry.name))
            } catch {}
        }
        return pids
    }
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return []
    return result.stdout
        .split('\n')
        .filter(line => line.startsWith('p'))
        .map(line => Number(line.slice(1)))
        .filter(Number.isSafeInteger)
}

/** @param {number} port */
const portIsOccupied = async (port, listenersFor = listenerPids, portAvailable = portIsAvailable) =>
    listenersFor(port).length > 0 || !(await portAvailable(port))

/**
 * @param {Pick<DevelopmentAllocation,'bundle'|'unverifiedPorts'> & {holders: Pick<ProcessHolder,'role'>[]}} allocation
 * @param {boolean} lostDevelopmentHolder
 */
export const unverifiedDevelopmentPorts = async (
    allocation,
    lostDevelopmentHolder,
    listenersFor = listenerPids,
    portAvailable = portIsAvailable,
) => {
    if (allocation.holders.some(isDevelopmentHolder)) return []
    const ports = lostDevelopmentHolder
        ? Object.values(allocation.bundle)
        : (allocation.unverifiedPorts ?? [])
    const occupied = await Promise.all(ports.map(port => portIsOccupied(port, listenersFor, portAvailable)))
    return ports.filter((_, index) => occupied[index])
}

/** @param {DevelopmentAllocation} allocation */
const unverifiedListenerMessage = allocation =>
    `Development ports ${(allocation.unverifiedPorts ?? []).map(port => `${port} (PIDs ${listenerPids(port).join(', ') || 'unknown'})`).join('; ')} remain occupied without a verified holder. Stop these listeners manually; dev-stop will not signal an unverified PID.`

/**
 * @param {number} rootPid
 * @param {string | null} rootStartIdentity
 * @param {number[]} ports
 */
const ownedListenerProcess = (rootPid, rootStartIdentity, ports) => {
    const candidates = ports
        .map(port => new Set(listenerPids(port)))
        .reduce((intersection, pids) => new Set([...intersection].filter(pid => pids.has(pid))))
    if (candidates.size === 0) return null
    const snapshot = snapshotProcessTree(rootPid)
    if (!snapshot.some(record => record.pid === rootPid && record.startIdentity === rootStartIdentity)) {
        return null
    }
    return snapshot.find(record => candidates.has(record.pid)) ?? null
}

/**
 * @param {DevelopmentAllocation} allocation
 * @param {ProcessHolder} registeringHolder
 */
const assertPersistedBundleUsable = async (allocation, registeringHolder) => {
    const liveHolders = [
        ...allocation.holders.filter(holderIsLive),
        ...(registeringHolder ? [registeringHolder] : []),
    ]
    /** @type {Map<string, Set<number>>} */
    const ownedListenerPids = new Map()
    for (const holder of liveHolders) {
        if (!['dev-renderer', 'dev-electron'].includes(holder.role)) continue
        const owned = ownedListenerPids.get(holder.role) ?? new Set()
        snapshotProcessTree(holder.pid).forEach(record => owned.add(record.pid))
        ownedListenerPids.set(holder.role, owned)
    }
    for (const [name, port] of Object.entries(allocation.bundle)) {
        if (await portIsAvailable(port)) continue
        const listeners = listenerPids(port)
        const owningRole = name === 'renderer' ? 'dev-renderer' : 'dev-electron'
        const owned = listeners.some(listenerPid => ownedListenerPids.get(owningRole)?.has(listenerPid))
        if (owned) continue
        const pid = listeners[0]
        const started = pid ? processStartIdentity(pid) : 'unknown'
        throw new InstanceError(
            `Persisted ${name} port ${port} for dev in ${allocation.path} is occupied by an unrelated process` +
                `${pid ? `, PID ${pid}, process start ${started}` : ''}. Run make dev-reallocate after stopping or identifying it.`,
            'PORT_CONFLICT',
        )
    }
}

/** @param {Registry} registry */
const occupiedPorts = registry => {
    /** @type {Set<number>} */
    const ports = new Set()
    for (const allocation of Object.values(registry.allocations)) {
        Object.values(allocation.bundle).forEach(port => ports.add(port))
    }
    for (const transient of Object.values(registry.transients)) {
        Object.values(transient.bundle).forEach(port => ports.add(port))
    }
    return ports
}

/**
 * @param {Registry} registry
 * @param {PortBundle | null} [requested]
 * @param {string | null} [excludeWorktreeId]
 */
const allocateBundle = async (registry, requested = null, excludeWorktreeId = null) => {
    const reserved = occupiedPorts({
        ...registry,
        allocations: Object.fromEntries(
            Object.entries(registry.allocations).filter(([id]) => id !== excludeWorktreeId),
        ),
    })
    if (requested) {
        if (
            Object.values(requested).some(port => reserved.has(port)) ||
            !(await bundleIsAvailable(requested))
        ) {
            throw new InstanceError(
                `Requested port bundle is unavailable: ${JSON.stringify(requested)}`,
                'PORT_CONFLICT',
            )
        }
        return requested
    }
    for (let slot = 0; slot < 60_000; slot += 1) {
        const bundle = {
            renderer: defaultPorts.renderer + slot,
            cdp: defaultPorts.cdp + slot,
            inspector: defaultPorts.inspector + slot,
        }
        if (Object.values(bundle).some(port => port > 65535 || reserved.has(port))) continue
        if (await bundleIsAvailable(bundle)) return bundle
    }
    throw new InstanceError('No complete loopback port bundle is available.', 'PORT_EXHAUSTED')
}

/**
 * @param {string} worktreeId
 * @param {string} role
 * @param {string | null} [parentHolderId]
 * @param {string | null} [knownStartIdentity]
 * @returns {Promise<ProcessHolder>}
 */
const newHolder = async (
    worktreeId,
    role,
    pid = process.pid,
    parentHolderId = null,
    processGroup = false,
    knownStartIdentity = null,
) => {
    const startIdentity = knownStartIdentity ?? processStartIdentity(pid)
    if (!startIdentity) throw new InstanceError(`PID ${pid} is not running`, 'PROCESS_NOT_FOUND')
    return {
        id: randomUUID(),
        role,
        pid,
        startIdentity,
        heartbeatAt: iso(nowMs()),
        worktreeId,
        ...(parentHolderId ? { parentHolderId } : {}),
        ...(processGroup ? { processGroup: true } : {}),
    }
}

/**
 * @param {Manifest | null} manifest
 * @param {Worktree} worktree
 */
const manifestPathBelongsElsewhere = (manifest, worktree) =>
    manifest &&
    ((manifest.worktreeIdentity && manifest.worktreeIdentity !== worktree.identity) ||
        (!sameCanonicalPath(manifest.path, worktree.root) && existsSync(manifest.path)))

/**
 * @param {Registry} registry
 * @param {Manifest | null} manifest
 * @param {Worktree} worktree
 */
const allocationForManifest = (registry, manifest, worktree, rejectCopied = true) => {
    const allocation = manifest ? registry.allocations[manifest.worktreeId] : null
    if (!allocation) {
        if (rejectCopied && manifest && manifestPathBelongsElsewhere(manifest, worktree)) {
            throw new InstanceError(
                `Manifest belongs to ${manifest.path}, not ${worktree.root}. Allocate a new instance in this worktree.`,
                'MANIFEST_OWNERSHIP_CONFLICT',
            )
        }
        return null
    }
    // A path is not proof that an older allocation belongs to the current checkout.
    // A replacement checkout can inherit both the path and the legacy manifest.
    if (!allocation.worktreeIdentity) return null
    if (allocation.worktreeIdentity !== worktree.identity) {
        if (rejectCopied) {
            throw new InstanceError(
                `Manifest belongs to another checkout, not ${worktree.root}. Allocate a new instance in this worktree.`,
                'MANIFEST_OWNERSHIP_CONFLICT',
            )
        }
        return null
    }
    return allocation
}

/**
 * @param {Registry} registry
 * @param {Manifest | null} manifest
 * @param {Worktree} worktree
 */
const allocationForWorktree = (registry, manifest, worktree, rejectCopied = true) => {
    if (manifest) {
        const ownedByManifest = allocationForManifest(registry, manifest, worktree, rejectCopied)
        if (ownedByManifest) return ownedByManifest
    }
    const matches = Object.values(registry.allocations).filter(
        allocation => allocation.worktreeIdentity === worktree.identity,
    )
    if (matches.length > 1) {
        throw new InstanceError('Multiple allocations match this worktree', 'REGISTRY_CONFLICT')
    }
    return matches[0] ?? null
}

/**
 * @param {DevelopmentAllocation} allocation
 * @param {Worktree} worktree
 */
const updateAllocationLocation = async (allocation, worktree) => {
    if (!sameCanonicalPath(allocation.path, worktree.root)) {
        const oldDefaultAppDataPath = await canonicalizePath(join(allocation.path, '.app-data.dev'))
        if (allocation.appDataPath === oldDefaultAppDataPath) {
            allocation.appDataPath = await canonicalizePath(join(worktree.root, '.app-data.dev'))
            allocation.claims = [
                `electron-development-bundle:${allocation.worktreeId}`,
                `app-data:${allocation.appDataPath}`,
            ]
        }
    }
    allocation.path = worktree.root
    delete allocation.missingSince
    allocation.worktreeIdentity = worktree.identity
    allocation.branch = worktree.branch
}

const allocateDevelopmentWithResult = async ({ reallocate = false } = {}) => {
    const worktree = await resolveWorktree()
    const initialManifest = await readManifest(worktree)
    const requestedAppDataPath = await appDataFor(worktree)
    const hasAppDataOverride = process.env['RELEASE_MAESTRO_APP_DATA_DIR'] !== undefined
    return withRegistry(async (registry, paths) => {
        const manifest = (await readManifest(worktree)) ?? initialManifest
        const manifestId = manifest?.worktreeId
        const persisted = manifestId ? registry.allocations[manifestId] : null
        const existing = allocationForWorktree(registry, manifest, worktree, false)
        const reusableManifest =
            manifest?.worktreeIdentity === worktree.identity &&
            !manifestPathBelongsElsewhere(manifest, worktree) &&
            !persisted
        const worktreeId = existing?.worktreeId ?? (reusableManifest ? manifest.worktreeId : randomUUID())
        const oldDefaultAppDataPath = existing
            ? await canonicalizePath(join(existing.path, '.app-data.dev'))
            : null
        const appDataPath =
            existing && !hasAppDataOverride && existing.appDataPath !== oldDefaultAppDataPath
                ? existing.appDataPath
                : requestedAppDataPath
        const appDataClaim = `app-data:${appDataPath}`
        if (existing?.holders.length && hasAppDataOverride && existing.appDataPath !== requestedAppDataPath) {
            throw new InstanceError(
                `The active development allocation uses app data ${existing.appDataPath}; refusing to replace it with ${requestedAppDataPath}. Stop the stack before changing RELEASE_MAESTRO_APP_DATA_DIR.`,
                'APP_DATA_CONFLICT',
            )
        }
        assertClaimsAvailable(registry, [appDataClaim], worktreeId, 'dev')

        const requestedBundle = manualBundle()
        if (existing && !reallocate) {
            existing.path = worktree.root
            delete existing.missingSince
            existing.worktreeIdentity = worktree.identity
            existing.branch = worktree.branch
            existing.appDataPath = appDataPath
            existing.claims = [`electron-development-bundle:${worktreeId}`, appDataClaim]
            existing.updatedAt = iso(nowMs())
            existing.generation = registry.generation + 1
            await writeManifest(worktree, existing, registry.generation + 1)
            await appendEvent(paths, 'dev-allocation-reused', {
                worktreeId,
                path: worktree.root,
                ports: existing.bundle,
            })
            return { allocation: existing, created: false }
        }

        if (existing?.unverifiedPorts?.length) {
            throw new InstanceError(unverifiedListenerMessage(existing), 'UNVERIFIED_LISTENER')
        }
        if (existing?.holders.length) {
            throw new InstanceError(
                'Cannot reallocate while validated holders remain. Run make dev-stop first.',
                'LIVE_HOLDERS',
            )
        }
        const bundle = await allocateBundle(
            registry,
            requestedBundle,
            requestedBundle ? existing?.worktreeId : null,
        )
        const allocation = {
            worktreeId,
            generation: registry.generation + 1,
            path: worktree.root,
            worktreeIdentity: worktree.identity,
            branch: worktree.branch,
            bundle,
            appDataPath,
            claims: [`electron-development-bundle:${worktreeId}`, appDataClaim],
            holders: [],
            createdAt: existing?.createdAt ?? iso(nowMs()),
            updatedAt: iso(nowMs()),
            inactiveSince: null,
            releaseWhenIdle: false,
            wasActive: false,
        }
        registry.allocations[worktreeId] = allocation
        await writeManifest(worktree, allocation, registry.generation + 1)
        await appendEvent(paths, reallocate ? 'dev-allocation-reallocated' : 'dev-allocation-created', {
            worktreeId,
            path: worktree.root,
            ports: bundle,
        })
        return { allocation, created: !existing }
    })
}

/** @param {{reallocate?: boolean}} [options] */
export const allocateDevelopment = async options => (await allocateDevelopmentWithResult(options)).allocation

export const getDevelopment = async ({ allocate = false } = {}) => {
    const worktree = await resolveWorktree()
    const manifest = await readManifest(worktree)
    if (!manifest) return allocate ? allocateDevelopment() : null
    const result = await withRegistry(async registry => {
        const allocation = allocationForManifest(registry, manifest, worktree)
        if (!allocation) return
        await updateAllocationLocation(allocation, worktree)
        allocation.updatedAt = iso(nowMs())
        allocation.generation = registry.generation + 1
        return allocation
    })
    if (!result && allocate) return allocateDevelopment()
    if (result && manifest.registryGeneration !== result.generation)
        await writeManifest(worktree, result, result.generation)
    return result ?? null
}

/**
 * @param {string} role
 * @param {string | null} [parentHolderId]
 * @param {string | null} [knownStartIdentity]
 * @param {DevelopmentAllocation | null} [parentAllocation]
 */
export const registerDevelopmentHolder = async (
    role,
    pid = process.pid,
    parentHolderId = null,
    processGroup = false,
    knownStartIdentity = null,
    parentAllocation = null,
) => {
    let allocation = parentAllocation
        ? await withRegistry(async registry => {
              const current = registry.allocations[parentAllocation.worktreeId]
              if (!current || current.worktreeIdentity !== parentAllocation.worktreeIdentity) {
                  throw new InstanceError(
                      'Development allocation changed during holder registration. Retry the command.',
                      'ALLOCATION_CHANGED',
                  )
              }
              return current
          })
        : await allocateDevelopment()
    const holder = await newHolder(
        allocation.worktreeId,
        role,
        pid,
        parentHolderId,
        processGroup,
        knownStartIdentity,
    )
    await assertPersistedBundleUsable(allocation, holder)
    await withRegistry(async (registry, paths) => {
        const current = registry.allocations[allocation.worktreeId]
        if (!current) throw new InstanceError('Development allocation disappeared during registration')
        if (
            current.bundle.renderer !== allocation.bundle.renderer ||
            current.bundle.cdp !== allocation.bundle.cdp ||
            current.bundle.inspector !== allocation.bundle.inspector ||
            current.worktreeIdentity !== allocation.worktreeIdentity
        ) {
            throw new InstanceError(
                'Development allocation changed during holder registration. Retry the command.',
                'ALLOCATION_CHANGED',
            )
        }
        allocation = current
        if (role === 'dev-supervisor') {
            const other = current.holders.find(
                item =>
                    ['dev-supervisor', 'dev-renderer', 'dev-electron'].includes(item.role) &&
                    holderIsLive(item),
            )
            if (other) {
                throw new InstanceError(
                    `The dev workflow already owns ${current.path}: ${other.role}, PID ${other.pid}, process start ${other.startIdentity}, since ${other.heartbeatAt}.`,
                    'DUPLICATE_WORKFLOW',
                )
            }
        }
        assertClaimsAvailable(registry, current.claims, current.worktreeId, 'dev')
        current.holders.push(holder)
        current.inactiveSince = null
        current.wasActive = true
        current.updatedAt = iso(nowMs())
        await appendEvent(paths, 'holder-registered', {
            worktreeId: current.worktreeId,
            path: current.path,
            role,
            holder: { id: holder.id, pid: holder.pid, startIdentity: holder.startIdentity },
        })
    })
    return { allocation, holder }
}

/**
 * @param {string} role
 * @param {number[]} ports
 * @param {number} launcherPid
 * @param {string} launcherStartIdentity
 * @param {string} parentHolderId
 * @param {AbortSignal | null} [signal]
 * @param {DevelopmentAllocation | null} [parentAllocation]
 */
export const registerDevelopmentListenerHolder = async (
    role,
    ports,
    launcherPid,
    launcherStartIdentity,
    parentHolderId,
    signal = null,
    timeoutMs = 5_000,
    parentAllocation = null,
) => {
    const deadline = nowMs() + timeoutMs
    do {
        if (signal?.aborted) return null
        let listener = null
        try {
            if (processStartIdentity(launcherPid) !== launcherStartIdentity) break
            listener = ownedListenerProcess(launcherPid, launcherStartIdentity, ports)
        } catch (error) {
            if (errorCode(error) !== 'PROCESS_IDENTITY_UNKNOWN') throw error
        }
        if (listener) {
            if (signal?.aborted) return null
            return registerDevelopmentHolder(
                role,
                listener.pid,
                parentHolderId,
                false,
                listener.startIdentity,
                parentAllocation,
            )
        }
        await sleep(100)
    } while (nowMs() < deadline)
    if (signal?.aborted) return null
    const listeners = ports.map(port => `${port}: ${listenerPids(port).join(',') || 'none'}`)
    throw new InstanceError(
        `Could not identify the ${role} listener under launcher PID ${launcherPid} (${listeners.join('; ')}).`,
        'LISTENER_OWNER_NOT_FOUND',
    )
}

/** @param {string} holderId */
export const heartbeatDevelopmentHolder = async holderId => {
    await heartbeatDevelopmentHolders([holderId])
}

/** @param {string[]} holderIds */
export const heartbeatDevelopmentHolders = async holderIds => {
    const ids = new Set(holderIds)
    await withRegistry(async registry => {
        for (const allocation of Object.values(registry.allocations)) {
            for (const holder of allocation.holders) {
                if (!ids.has(holder.id) || !holderIsLive(holder)) continue
                holder.heartbeatAt = iso(nowMs())
                allocation.updatedAt = holder.heartbeatAt
            }
        }
    })
}

/** @param {string} holderId */
export const removeDevelopmentHolder = async holderId => {
    await withRegistry(async (registry, paths) => {
        for (const allocation of Object.values(registry.allocations)) {
            const before = allocation.holders.length
            const hadDevelopmentHolder = allocation.holders.some(isDevelopmentHolder)
            allocation.holders = allocation.holders.filter(holder => holder.id !== holderId)
            if (allocation.holders.length === before) continue
            allocation.updatedAt = iso(nowMs())
            const lostDevelopmentHolder =
                hadDevelopmentHolder && !allocation.holders.some(isDevelopmentHolder)
            allocation.unverifiedPorts = await unverifiedDevelopmentPorts(allocation, lostDevelopmentHolder)
            if (allocation.holders.length === 0) {
                allocation.inactiveSince = allocation.unverifiedPorts.length ? null : iso(nowMs())
            }
            await appendEvent(paths, 'holder-removed', { worktreeId: allocation.worktreeId, holderId })
            if (
                allocation.releaseWhenIdle &&
                allocation.holders.length === 0 &&
                !allocation.unverifiedPorts.length
            ) {
                delete registry.allocations[allocation.worktreeId]
                await appendEvent(paths, 'dev-allocation-released', {
                    worktreeId: allocation.worktreeId,
                    reason: 'release-when-idle',
                })
            }
            return
        }
    })
}

export const releaseDevelopment = async ({ force = false, requestWhenIdle = false } = {}) => {
    const worktree = await resolveWorktree()
    const manifest = await readManifest(worktree)
    return withRegistry(async (registry, paths) => {
        const ownedByManifest = allocationForWorktree(registry, manifest, worktree, !force)
        const allocation =
            ownedByManifest ??
            (force
                ? Object.values(registry.allocations).find(candidate =>
                      sameCanonicalPath(candidate.path, worktree.root),
                  )
                : null)
        if (!allocation) return { released: false, reason: 'unallocated' }
        if (allocation.holders.length > 0) {
            if (requestWhenIdle) {
                allocation.releaseWhenIdle = true
                await appendEvent(paths, 'release-when-idle-requested', {
                    worktreeId: allocation.worktreeId,
                    holders: allocation.holders.map(({ id, role, pid, startIdentity }) => ({
                        id,
                        role,
                        pid,
                        startIdentity,
                    })),
                })
                return { released: false, reason: 'live-holders', requested: true }
            }
            const details = allocation.holders
                .map(holder => `${holder.role} PID ${holder.pid} started ${holder.startIdentity}`)
                .join(', ')
            throw new InstanceError(
                `Refusing release while validated holders remain: ${details}`,
                'LIVE_HOLDERS',
            )
        }
        if (allocation.unverifiedPorts?.length) {
            if (requestWhenIdle) {
                allocation.releaseWhenIdle = true
                return { released: false, reason: 'unverified-listener', requested: true }
            }
            throw new InstanceError(unverifiedListenerMessage(allocation), 'UNVERIFIED_LISTENER')
        }
        delete registry.allocations[allocation.worktreeId]
        await appendEvent(paths, 'dev-allocation-released', {
            worktreeId: allocation.worktreeId,
            reason: force ? 'forced-corrupt-metadata-release' : 'explicit',
        })
        return { released: true }
    })
}

export const statusDevelopment = async () => {
    const worktree = await resolveWorktree()
    const manifest = await readManifest(worktree)
    const { status, instances } = await withRegistry(async registry => {
        const instances = describeInstances(registry)
        const allocation = allocationForWorktree(registry, manifest, worktree)
        if (!allocation) {
            const status = manifest
                ? { state: 'reclaimable', path: worktree.root, branch: worktree.branch, manifest }
                : { state: 'unallocated', path: worktree.root, branch: worktree.branch }
            return { status, instances }
        }
        await updateAllocationLocation(allocation, worktree)
        allocation.updatedAt = iso(nowMs())
        allocation.generation = registry.generation + 1
        await writeManifest(worktree, allocation, registry.generation + 1)
        return { status: describeDevelopmentAllocation(allocation), instances }
    })
    const discovered = await discoverUnmanagedProcesses(worktree, instances)
    return {
        ...status,
        ...discovered,
        unmanagedProcesses: discovered.unmanagedProcesses.filter(
            candidate => candidate.path === worktree.root,
        ),
    }
}

/** @param {Registry} registry */
const describeInstances = registry => {
    const development = Object.values(registry.allocations).map(allocation => ({
        kind: /** @type {const} */ ('development'),
        ...describeDevelopmentAllocation(allocation),
    }))
    const workflows = Object.values(registry.transients).map(transient => {
        const holders = [transient.holder, transient.childHolder, transient.listenerHolder].filter(
            holder => holder !== undefined,
        )
        return {
            ...transient,
            kind: /** @type {const} */ ('workflow'),
            state: 'active',
            health: holdersHealth(holders),
            ageMs: nowMs() - Date.parse(transient.createdAt),
            slot: developmentSlot(transient.bundle),
            holders,
        }
    })
    return [...development, ...workflows].sort((left, right) => left.bundle.renderer - right.bundle.renderer)
}

export const listInstances = async () => {
    const instances = await withRegistry(async registry => describeInstances(registry))
    const worktree = await resolveWorktree().catch(error => {
        if (error.code === 'NOT_A_WORKTREE') return null
        throw error
    })
    return { instances, ...(await discoverUnmanagedProcesses(worktree, instances)) }
}

export const stopDevelopment = async () => {
    const worktree = await resolveWorktree()
    const manifest = await readManifest(worktree)
    const stopped = []
    const registered = await withRegistry(async (registry, paths) => {
        const allocation = allocationForWorktree(registry, manifest, worktree)
        const developmentHolders = allocation
            ? allocation.holders.filter(holder => holder.worktreeId === allocation.worktreeId)
            : []
        const orphanedWorkflowHolders = Object.values(registry.transients)
            .filter(
                transient =>
                    transient.worktreeIdentity === worktree.identity && !holderIsLive(transient.holder),
            )
            .flatMap(transient =>
                [transient.childHolder, transient.listenerHolder].filter(holder => holder !== undefined),
            )
        const holders = [...developmentHolders, ...orphanedWorkflowHolders]
        const targets = rootProcessHolders(holders)
        if (!holders.length) return { holders, targets }
        await appendEvent(paths, 'dev-stop-requested', {
            worktreeId: holders[0].worktreeId,
            targets: targets.map(({ role, pid, startIdentity }) => ({ role, pid, startIdentity })),
        })
        return { holders, targets }
    })
    const listed = await listInstances()
    const unmanaged = listed.unmanagedProcesses.filter(
        candidate => candidate.path === worktree.root && candidate.stoppable,
    )
    const holders = [...registered.holders, ...unmanaged]
    const targets = [...registered.targets, ...unmanaged]
    if (unmanaged.length) {
        await withRegistry(async (_, paths) =>
            appendEvent(paths, 'unmanaged-dev-stop-requested', {
                path: worktree.root,
                targets: unmanaged.map(({ role, pid, startIdentity }) => ({ role, pid, startIdentity })),
            }),
        )
    }
    await Promise.all(
        targets.map(holder =>
            holderIsLive(holder) ? stopProcessTree(holder.pid, holder.startIdentity) : undefined,
        ),
    )
    const survivors = [
        ...new Map(
            holders.filter(holderIsLive).map(holder => [`${holder.pid}:${holder.startIdentity}`, holder]),
        ).values(),
    ]
    for (const holder of survivors) {
        signalProcessTree(holder.pid, 'SIGKILL', holder.startIdentity)
    }
    const hardStopDeadline = nowMs() + 2_000
    while (survivors.some(holderIsLive) && nowMs() < hardStopDeadline) {
        await sleep(25)
    }
    const unverifiedMessage = await withRegistry(async registry => {
        const allocation = allocationForWorktree(registry, manifest, worktree)
        return allocation?.unverifiedPorts?.length ? unverifiedListenerMessage(allocation) : null
    })
    const failed = holders.filter(holderIsLive)
    if (failed.length > 0) {
        const details = failed
            .map(holder => `${holder.role} PID ${holder.pid} started ${holder.startIdentity}`)
            .join(', ')
        throw new InstanceError(`Failed to stop validated holders: ${details}`, 'STOP_FAILED')
    }
    if (unverifiedMessage) throw new InstanceError(unverifiedMessage, 'UNVERIFIED_LISTENER')
    stopped.push(...holders.map(({ role, pid, startIdentity }) => ({ role, pid, startIdentity })))
    return stopped
}

/**
 * @param {string} workflow
 * @param {string} appDataPath
 * @param {string} worktreeId
 */
const workflowClaims = (workflow, appDataPath, worktreeId) => {
    switch (workflow) {
        case 'electron-e2e':
            return [`workflow:electron-e2e:${worktreeId}`, `app-data:${appDataPath}`]
        case 'renderer-e2e':
            return [`workflow:renderer-e2e:${worktreeId}`]
        default:
            throw new InstanceError(`Unknown workflow: ${workflow}`, 'INVALID_WORKFLOW')
    }
}

/** @param {string} workflow */
export const allocateTransient = async workflow => {
    const worktree = await resolveWorktree()
    const appDataPath = await canonicalizePath(join(worktree.root, '.app-data.e2e', workflow))
    const initialManifest = await readManifest(worktree)
    const copiedManifest = initialManifest
        ? manifestPathBelongsElsewhere(initialManifest, worktree) ||
          (await withRegistry(async registry =>
              Boolean(
                  registry.allocations[initialManifest.worktreeId] &&
                  !allocationForManifest(registry, initialManifest, worktree, false),
              ),
          ))
        : false
    let selectedManifest = initialManifest
    if (!initialManifest || copiedManifest) {
        const { allocation, created } = await allocateDevelopmentWithResult()
        if (created) {
            await withRegistry(async (registry, paths) => {
                const current = registry.allocations[allocation.worktreeId]
                if (!current || current.holders.length > 0) return
                delete registry.allocations[allocation.worktreeId]
                await appendEvent(paths, 'dev-allocation-released', {
                    worktreeId: allocation.worktreeId,
                    reason: 'transient-identity-initialization',
                })
            })
        }
        selectedManifest = await readManifest(worktree)
    }
    const manifest = selectedManifest
    if (!manifest) throw new InstanceError('Could not create the worktree identity manifest')
    return withRegistry(async (registry, paths) => {
        const allocation = allocationForWorktree(registry, manifest, worktree)
        const worktreeId = allocation?.worktreeId ?? manifest.worktreeId
        if (allocation) {
            await updateAllocationLocation(allocation, worktree)
        }
        if (allocation && manifest.worktreeId !== worktreeId) {
            await writeManifest(worktree, allocation, registry.generation + 1)
        }
        const claims = workflowClaims(workflow, appDataPath, worktreeId)
        assertClaimsAvailable(registry, claims, worktreeId)
        const id = randomUUID()
        const transient = {
            id,
            worktreeId,
            worktreeIdentity: worktree.identity,
            workflow,
            path: worktree.root,
            createdAt: iso(nowMs()),
            bundle: await allocateBundle(registry),
            appDataPath,
            claims,
            holder: await newHolder(worktreeId, `workflow:${workflow}`),
        }
        registry.transients[id] = transient
        await appendEvent(paths, 'transient-allocation-created', {
            transientId: id,
            worktreeId,
            workflow,
            ports: transient.bundle,
        })
        return transient
    })
}

/** @param {string} id */
export const heartbeatTransient = async id => {
    await withRegistry(async registry => {
        const transient = registry.transients[id]
        if (transient && holderIsLive(transient.holder)) transient.holder.heartbeatAt = iso(nowMs())
        if (transient?.childHolder && holderIsLive(transient.childHolder)) {
            transient.childHolder.heartbeatAt = iso(nowMs())
        }
        if (transient?.listenerHolder && holderIsLive(transient.listenerHolder)) {
            transient.listenerHolder.heartbeatAt = iso(nowMs())
        }
    })
}

/**
 * @param {string} id
 * @param {number} pid
 * @param {string | null} [startIdentity]
 */
export const setTransientChildHolder = async (id, pid, startIdentity = null) => {
    const childStartIdentity = startIdentity ?? processStartIdentity(pid)
    if (!childStartIdentity) return false
    await withRegistry(async registry => {
        const transient = registry.transients[id]
        if (!transient) throw new InstanceError(`Transient allocation ${id} no longer exists`)
        transient.childHolder = await newHolder(
            transient.worktreeId,
            `workflow:${transient.workflow}`,
            pid,
            null,
            false,
            childStartIdentity,
        )
    })
    return true
}

/**
 * @param {string} id
 * @param {number} launcherPid
 * @param {string | null} launcherStartIdentity
 * @param {number} port
 */
export const registerTransientListenerHolder = async (id, launcherPid, launcherStartIdentity, port) => {
    const listener = ownedListenerProcess(launcherPid, launcherStartIdentity, [port])
    if (!listener) return null
    return withRegistry(async registry => {
        const transient = registry.transients[id]
        if (!transient) return null
        if (processStartIdentity(listener.pid) !== listener.startIdentity) return null
        if (
            transient.listenerHolder?.pid === listener.pid &&
            transient.listenerHolder.startIdentity === listener.startIdentity
        ) {
            return transient.listenerHolder
        }
        const holder = await newHolder(
            transient.worktreeId,
            `workflow-listener:${transient.workflow}`,
            listener.pid,
            null,
            false,
            listener.startIdentity,
        )
        transient.listenerHolder = holder
        return holder
    })
}

/** @param {string} id */
export const releaseTransient = async id => {
    return withRegistry(async (registry, paths) => {
        const transient = registry.transients[id]
        if (!transient) return { released: false, reason: 'unallocated' }
        if (transient.childHolder && holderIsLive(transient.childHolder)) {
            return { released: false, reason: 'live-holder' }
        }
        if (transient.listenerHolder && holderIsLive(transient.listenerHolder)) {
            return { released: false, reason: 'live-holder' }
        }
        if (await portIsOccupied(transient.bundle.renderer)) {
            const port = transient.bundle.renderer
            const pids = listenerPids(port)
            await appendEvent(paths, 'transient-release-deferred', {
                transientId: id,
                worktreeId: transient.worktreeId,
                workflow: transient.workflow,
                port,
                pids,
            })
            return { released: false, reason: 'occupied-port', port, pids }
        }
        delete registry.transients[id]
        await appendEvent(paths, 'transient-allocation-released', {
            transientId: id,
            worktreeId: transient.worktreeId,
            workflow: transient.workflow,
        })
        return { released: true }
    })
}

/**
 * @param {PortBundle} bundle
 * @param {string | null} [appDataPath]
 */
export const bundleEnvironment = (bundle, appDataPath = null) => ({
    RELEASE_MAESTRO_RENDERER_PORT: String(bundle.renderer),
    RELEASE_MAESTRO_CDP_PORT: String(bundle.cdp),
    RELEASE_MAESTRO_INSPECTOR_PORT: String(bundle.inspector),
    ...(appDataPath ? { RELEASE_MAESTRO_APP_DATA_DIR: appDataPath } : {}),
})

const windowsMetaCharacters = /([()\][%!^"`<>&|;, *?])/g
/** @param {string} command */
const escapeWindowsCommand = command => command.replace(windowsMetaCharacters, '^$1')
/**
 * @param {string} argument
 * @param {boolean} doubleEscape
 */
const escapeWindowsArgument = (argument, doubleEscape) => {
    let value = String(argument)
    value = value.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"')
    value = value.replace(/(?=(\\+?)?)\1$/g, '$1$1')
    value = `"${value}"`.replace(windowsMetaCharacters, '^$1')
    if (doubleEscape) value = value.replace(windowsMetaCharacters, '^$1')
    return value
}

/** @param {string} command */
const resolveWindowsCommand = command => {
    if (command.includes('/') || command.includes('\\')) return command
    const extensions = (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    for (const directory of (process.env['PATH'] ?? '').split(';')) {
        if (/\.(?:com|exe|bat|cmd)$/i.test(command)) {
            const candidate = join(directory, command)
            if (existsSync(candidate)) return candidate
            continue
        }
        for (const extension of extensions) {
            const candidate = join(directory, `${command}${extension}`)
            if (existsSync(candidate)) return candidate
        }
        const unextended = join(directory, command)
        if (existsSync(unextended)) {
            try {
                if (/^#!\s*(?:\/usr\/bin\/env\s+)?node(?:\s|$)/.test(readFileSync(unextended, 'utf8'))) {
                    return unextended
                }
            } catch {
                // A directory or unreadable shim cannot be launched as a Node script.
            }
        }
    }
    return command
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} options
 */
const spawnPortable = (command, args, options) => {
    if (process.platform !== 'win32') return spawn(command, args, options)
    const resolved = resolveWindowsCommand(command)
    if (!/\.(?:cmd|bat)$/i.test(resolved)) {
        if (!/\.(?:com|exe)$/i.test(resolved) && existsSync(resolved)) {
            const shebang = readFileSync(resolved, 'utf8').match(/^#!\s*(?:\/usr\/bin\/env\s+)?([^\s]+)/)
            if (shebang && basename(shebang[1]).toLowerCase() === 'node') {
                return spawn(process.execPath, [resolved, ...args], options)
            }
        }
        return spawn(resolved, args, options)
    }
    const doubleEscape = basename(dirname(resolved)).toLowerCase() === '.bin'
    const commandLine = [
        escapeWindowsCommand(resolved),
        ...args.map(argument => escapeWindowsArgument(argument, doubleEscape)),
    ].join(' ')
    return spawn(process.env['COMSPEC'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
        ...options,
        windowsVerbatimArguments: true,
    })
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} [options]
 * @returns {ManagedChild}
 */
export const spawnManaged = (command, args, options = {}) => {
    const child = spawnPortable(command, args, {
        stdio: 'inherit',
        detached: process.platform !== 'win32',
        ...options,
    })
    try {
        return Object.assign(child, {
            releaseMaestroStartIdentity: child.pid ? processStartIdentity(child.pid) : null,
        })
    } catch (error) {
        if (child.pid) child.kill('SIGKILL')
        return Object.assign(child, { releaseMaestroStartIdentity: null, releaseMaestroIdentityError: error })
    }
}

/**
 * @param {string} binary
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} [options]
 */
export const spawnPackageBinary = (binary, args, options = {}) => {
    const configured = process.env['RELEASE_MAESTRO_PNPM_COMMAND']?.trim()
    if (configured) return spawnManaged(configured, ['exec', binary, ...args], options)
    const npmExecPath = process.env['npm_execpath']?.trim()
    if (
        npmExecPath &&
        existsSync(npmExecPath) &&
        /(?:^|[/\\])pnpm(?:\.(?:[cm]?js|cmd|exe))?$/i.test(npmExecPath)
    ) {
        const commandArgs = ['exec', binary, ...args]
        return /\.[cm]?js$/i.test(npmExecPath)
            ? spawnManaged(process.execPath, [npmExecPath, ...commandArgs], options)
            : spawnManaged(npmExecPath, commandArgs, options)
    }
    const executableNames = process.platform === 'win32' ? ['pnpm.cmd', 'pnpm.exe', 'pnpm'] : ['pnpm']
    const available = (process.env['PATH'] ?? '')
        .split(delimiter)
        .some(directory => executableNames.some(name => existsSync(join(directory, name))))
    if (!available) {
        throw new InstanceError(
            'pnpm is unavailable. Install pnpm or set RELEASE_MAESTRO_PNPM_COMMAND.',
            'PNPM_NOT_FOUND',
        )
    }
    return spawnManaged('pnpm', ['exec', binary, ...args], options)
}

/**
 * @param {() => ManagedChild[]} children
 * @param {(signal: NodeJS.Signals) => void} [onSignal]
 */
export const forwardSignals = (children, onSignal = () => {}) => {
    const listeners = new Map()
    for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
        const listener = () => {
            onSignal(signal)
            for (const child of children()) {
                if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue
                if (child.releaseMaestroStartIdentity) {
                    signalProcessTree(child.pid, signal, child.releaseMaestroStartIdentity)
                } else {
                    child.kill(signal)
                }
            }
        }
        process.on(signal, listener)
        listeners.set(signal, listener)
    }
    return () => listeners.forEach((listener, signal) => process.off(signal, listener))
}

/** @param {() => Promise<unknown>} callback */
export const startHeartbeat = callback => {
    const timer = setInterval(() => void callback().catch(() => {}), 15_000)
    timer.unref()
    return () => clearInterval(timer)
}

/**
 * @param {number} port
 * @param {AbortSignal | null} [signal]
 */
export const waitForPort = async (port, timeoutMs = 120_000, signal = null) => {
    const deadline = nowMs() + timeoutMs
    while (nowMs() < deadline) {
        if (signal?.aborted) return
        for (const host of ['::1', '127.0.0.1']) {
            const connected = await new Promise(resolvePromise => {
                const socket = net.connect({ host, port })
                let settled = false
                /** @param {boolean} connectedValue */
                const finish = connectedValue => {
                    if (settled) return
                    settled = true
                    signal?.removeEventListener('abort', abort)
                    socket.destroy()
                    resolvePromise(connectedValue)
                }
                const abort = () => finish(false)
                socket.once('connect', () => {
                    finish(true)
                })
                socket.once('error', () => finish(false))
                socket.setTimeout(250, () => finish(false))
                signal?.addEventListener('abort', abort, { once: true })
            })
            if (connected) return
            if (signal?.aborted) return
        }
        await new Promise(resolvePromise => {
            const finish = () => {
                clearTimeout(timer)
                signal?.removeEventListener('abort', finish)
                resolvePromise(undefined)
            }
            const timer = setTimeout(finish, 100)
            signal?.addEventListener('abort', finish, { once: true })
        })
    }
    if (signal?.aborted) return
    throw new InstanceError(`Timed out waiting for loopback port ${port}`, 'PORT_TIMEOUT')
}

export const followLog = async ({ follow = false, json = false, color = false } = {}) => {
    const { log } = getStatePaths()
    let offset = 0
    /** @type {string | null} */
    let fileIdentity = null
    const printNew = async () => {
        let content = ''
        try {
            const handle = await open(log, 'r')
            try {
                const info = await handle.stat()
                const identity = `${info.dev}:${info.ino}`
                if (fileIdentity !== null && identity !== fileIdentity) offset = 0
                fileIdentity = identity
                content = await handle.readFile('utf8')
            } finally {
                await handle.close()
            }
        } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error
            fileIdentity = null
            offset = 0
        }
        if (content.length < offset) offset = 0
        const next = content.slice(offset)
        offset = content.length
        for (const line of next.split('\n').filter(Boolean)) {
            try {
                const event = JSON.parse(line)
                process.stdout.write(
                    json ? `${JSON.stringify(event)}\n` : `${formatLogEvent(event, { color })}\n\n`,
                )
            } catch {
                process.stdout.write(`${line}\n`)
            }
        }
    }
    await printNew()
    if (!follow) return
    for (;;) {
        await sleep(500)
        await printNew()
    }
}

/**
 * @param {Registry} registry
 * @param {string} canonical
 * @param {string | null} worktreeId
 */
const allocationAtWorktreePath = async (registry, canonical, worktreeId) => {
    for (const allocation of Object.values(registry.allocations)) {
        if (
            sameCanonicalPath(await canonicalizePath(allocation.path), canonical) &&
            (!worktreeId || allocation.worktreeId === worktreeId)
        ) {
            return allocation
        }
    }
    return null
}

/**
 * @param {string} worktreePath
 * @param {string | null} [worktreeId]
 */
export const releaseRemovedWorktree = async (worktreePath, worktreeId = null) => {
    const canonical = await canonicalizePath(worktreePath)
    if (existsSync(canonical)) return { released: false, reason: 'worktree-still-exists' }
    return withRegistry(async (registry, paths) => {
        const match = await allocationAtWorktreePath(registry, canonical, worktreeId)
        if (!match) return { released: false, reason: 'unallocated' }
        if (match.holders.length > 0 || match.unverifiedPorts?.length) {
            match.releaseWhenIdle = true
            return {
                released: false,
                reason: match.holders.length > 0 ? 'live-holders' : 'unverified-listener',
                requested: true,
            }
        }
        delete registry.allocations[match.worktreeId]
        await appendEvent(paths, 'removed-worktree-released', {
            worktreeId: match.worktreeId,
            path: canonical,
        })
        return { released: true }
    })
}
