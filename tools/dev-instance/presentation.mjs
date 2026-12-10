/** @import {PortBundle, ProcessHolder, UnmanagedProcess} from './core.mjs' */
/** @typedef {{slot: number | null, bundle: PortBundle}} SlottedInstance */

/** @param {SlottedInstance} instance */
const slotLabel = instance =>
    instance.slot === null ? `renderer ${instance.bundle.renderer}` : `slot ${instance.slot}`

const ansi = {
    bold: '\u001b[1m',
    dim: '\u001b[2m',
    cyan: '\u001b[36m',
    green: '\u001b[32m',
    red: '\u001b[31m',
    yellow: '\u001b[33m',
    reset: '\u001b[0m',
}

/**
 * @param {unknown} value
 * @param {string} style
 * @param {boolean} color
 */
const paint = (value, style, color) => (color ? `${style}${value}${ansi.reset}` : value)
/**
 * @param {string} value
 * @param {boolean} color
 */
const label = (value, color) => paint(value, ansi.cyan, color)
/**
 * @param {string} value
 * @param {boolean} color
 */
const state = (value, color) => paint(value, value === 'active' ? ansi.green : ansi.yellow, color)
/**
 * @param {string} value
 * @param {boolean} color
 */
const health = (value, color) => paint(value, value === 'healthy' ? ansi.green : ansi.yellow, color)

/** @param {{isTTY?: boolean}} [stream] */
export const useColor = (stream = process.stdout) => {
    if ('FORCE_COLOR' in process.env) return process.env['FORCE_COLOR'] !== '0'
    return Boolean(stream.isTTY && !('NO_COLOR' in process.env))
}

/** @param {string} message */
export const formatErrorMessage = (message, { color = false } = {}) => paint(message, ansi.red, color)

/**
 * @param {ProcessHolder[]} holders
 * @param {boolean} color
 */
const formatHolders = (holders, color) =>
    holders.length
        ? holders
              .map(
                  holder =>
                      `    ${label(holder.role, color)}: PID ${holder.pid}, started ${holder.startIdentity}`,
              )
              .join('\n')
        : '    none'

/**
 * @param {{port:number, pids:number[]}[] | undefined} listeners
 * @param {boolean} color
 */
const formatUnverifiedListeners = (listeners, color) =>
    listeners?.length
        ? `${label('unverified listeners', color)}: ${listeners.map(({ port, pids }) => `${port} (PIDs ${pids.join(', ') || 'unknown'})`).join('; ')}; stop manually`
        : null

/**
 * @param {{unmanagedProcesses?:UnmanagedProcess[], processDiscovery?:string}} discovery
 * @param {boolean} color
 */
const formatUnmanagedProcesses = ({ unmanagedProcesses = [], processDiscovery }, color) =>
    [
        ...unmanagedProcesses.map(
            process =>
                `${label(process.role, color)}: PID ${process.pid}, worktree ${process.path}, ports ${process.ports.join(', ') || 'not listening'}, ${process.stoppable ? 'dev-stop can stop this process' : 'stop manually'}`,
        ),
        processDiscovery && processDiscovery !== 'available'
            ? `Unregistered process discovery ${processDiscovery}; this list contains registered holders only.`
            : null,
    ]
        .filter(Boolean)
        .join('\n')

/** @param {SlottedInstance} instance */
export const developmentAppName = instance => `Release Maestro dev [${slotLabel(instance)}]`

/** @param {SlottedInstance & {appDataPath: string}} instance */
export const formatDevelopmentSummary = (instance, { color = false } = {}) =>
    [
        paint(`Release Maestro dev instance [${slotLabel(instance)}]`, ansi.bold, color),
        `  ${label('renderer ', color)} http://localhost:${instance.bundle.renderer}`,
        `  ${label('CDP      ', color)} http://127.0.0.1:${instance.bundle.cdp}`,
        `  ${label('inspector', color)} http://127.0.0.1:${instance.bundle.inspector}`,
        `  ${label('app data ', color)} ${instance.appDataPath}`,
        '',
    ].join('\r\n')

/** @param {Awaited<ReturnType<typeof import('./core.mjs').statusDevelopment>>} status */
export const formatDevelopmentStatus = (status, { color = false } = {}) => {
    if (!('bundle' in status))
        return [`${status.state}: ${status.path}`, formatUnmanagedProcesses(status, color)]
            .filter(Boolean)
            .join('\n')
    return [
        `${state(status.state, color)} (${health(status.health, color)}) [${slotLabel(status)}]`,
        `${label('worktree', color)}: ${status.path}`,
        `${label('identity', color)}: ${status.worktreeId}`,
        `${label('renderer', color)}: ${status.bundle.renderer}`,
        `${label('CDP', color)}: ${status.bundle.cdp}`,
        `${label('inspector', color)}: ${status.bundle.inspector}`,
        `${label('app data', color)}: ${status.appDataPath}`,
        `${label('age', color)}: ${Math.round(status.ageMs / 1000)}s`,
        `${label('resources', color)}: ${status.claims.join(', ')}`,
        `${label('holders', color)}:\n${formatHolders(status.holders, color)}`,
        formatUnverifiedListeners(status.unverifiedListeners, color),
        formatUnmanagedProcesses(status, color),
    ]
        .filter(Boolean)
        .join('\n')
}

/** @param {Awaited<ReturnType<typeof import('./core.mjs').listInstances>>} listed */
export const formatInstanceList = (listed, { color = false } = {}) => {
    const { instances } = listed
    const registered =
        instances.length === 0
            ? 'No registered instances.'
            : instances
                  .map(instance => {
                      const description =
                          instance.kind === 'development'
                              ? `development [${slotLabel(instance)}]`
                              : `${instance.workflow} [${slotLabel(instance)}]`
                      return [
                          `${paint(description, ansi.bold, color)}: ${state(instance.state, color)} (${health(instance.health, color)})`,
                          `  ${label('worktree', color)}: ${instance.path}`,
                          `  ${label('identity', color)}: ${instance.worktreeId}`,
                          `  ${label('renderer', color)}: ${instance.bundle.renderer}`,
                          `  ${label('CDP', color)}: ${instance.bundle.cdp}`,
                          `  ${label('inspector', color)}: ${instance.bundle.inspector}`,
                          `  ${label('holders', color)}:\n${formatHolders(instance.holders, color)}`,
                          instance.kind === 'development'
                              ? formatUnverifiedListeners(instance.unverifiedListeners, color)
                              : null,
                      ]
                          .filter(Boolean)
                          .join('\n')
                  })
                  .join('\n\n')
    return [registered, formatUnmanagedProcesses(listed, color)].filter(Boolean).join('\n\n')
}

/** @param {unknown} value */
const formatLogValue = value => (typeof value === 'string' ? value : JSON.stringify(value))

/** @param {Record<string, unknown>} event */
export const formatLogEvent = (event, { color = false } = {}) => {
    const { at, event: name, ...details } = event
    const failed = typeof name === 'string' && name.endsWith('-failed')
    return [
        `${paint(name ?? 'unknown event', failed ? ansi.red : ansi.bold, color)} ${paint(at ?? 'unknown time', ansi.dim, color)}`,
        ...Object.entries(details).map(([key, value]) => {
            const keyFormatted = paint(key + ':', ansi.dim, color)
            if (failed && (key === 'code' || key === 'reason')) {
                return `  ${keyFormatted} ${formatErrorMessage(formatLogValue(value), { color })}`
            }
            if (key == 'role') return `  ${keyFormatted} ${paint(value, ansi.cyan, color)}`
            if (key == 'path') return `  ${keyFormatted} ${paint(value, ansi.green, color)}`
            if (key == 'ports' && value !== null && typeof value === 'object') {
                return `  ${keyFormatted} ${Object.entries(value)
                    .map(([holder, port]) => `${holder} ${paint(port, ansi.cyan, color)}`)
                    .join(' | ')}`
            }
            if (key.endsWith('Id')) return `  ${keyFormatted} ${paint(value, ansi.dim, color)}`

            return `  ${keyFormatted} ${formatLogValue(value)}`
        }),
    ].join('\n')
}
