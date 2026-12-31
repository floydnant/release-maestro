const { execFileSync } = require('node:child_process')

/** The same value keys the Nx cache and identifies the bundled code. */
function buildRevision() {
    /** @param {string[]} args */
    const git = (...args) =>
        execFileSync('git', args, {
            cwd: __dirname,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()
    try {
        const head = git('rev-parse', '--verify', 'HEAD')
        if (/^[0-9a-f]{40}$/.test(head)) return head + (git('status', '--porcelain') ? '-dirty' : '')
    } catch {
        // Source archives may have no Git metadata.
    }
    return undefined
}

if (require.main === module) console.log(buildRevision() ?? 'unknown')
module.exports = buildRevision
