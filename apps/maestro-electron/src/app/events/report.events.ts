import { dialog, type WebFrameMain } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { viewerRequests, type SaveOutcome } from '@release-maestro/core'
import { buildReport, reportImports, type FrozenReport } from '../logging/support-report'
import { releaseUrlId, sessionId, snapshotLogs, latestSequence } from '../logging/logger'
import { diagnosticsWindow } from '../diagnostics-window'
import { bandcamp } from '../di'
import { environment } from '../../environments/environment'
import { handle } from './desktop-ipc'
import { writeReport } from '../logging/report-destination'

interface Preview {
    owner: WebFrameMain
    dispose: () => void
    report?: FrozenReport
    signal: AbortSignal
    saving: boolean
}
let current: Preview | undefined
let preparing = false

function claim(owner: WebFrameMain): Preview {
    const viewer = diagnosticsWindow()
    if (!viewer || owner !== viewer.webContents.mainFrame || current?.saving || preparing)
        throw new Error('Reports unavailable')
    current?.dispose()
    const contents = viewer.webContents
    const abort = new AbortController()
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (details.isMainFrame && !details.isSameDocument) dispose()
    }
    function dispose() {
        if (current?.signal === abort.signal) current = undefined
        abort.abort()
        contents.off('destroyed', dispose)
        contents.off('render-process-gone', dispose)
        contents.off('did-start-navigation', navigate)
    }
    contents.once('destroyed', dispose)
    contents.once('render-process-gone', dispose)
    contents.on('did-start-navigation', navigate)
    current = { owner, dispose, signal: abort.signal, saving: false }
    return current
}

let listing: ReturnType<typeof reportImports> | undefined
handle(viewerRequests.reportImports, () => {
    listing ??= Promise.all([snapshotLogs(), bandcamp.diagnostics(null)])
        .then(([logs, traffic]) => reportImports(logs, traffic))
        .catch(() => {
            throw new Error('Import history unavailable')
        })
        .finally(() => {
            listing = undefined
        })
    return listing
})

handle(viewerRequests.prepareReport, async (event, selection) => {
    if (!event.senderFrame) throw new Error('Reports unavailable')
    const preview = claim(event.senderFrame)
    preparing = true
    try {
        const { appPaths } = await import('../app-env')
        const cutoff = latestSequence()
        const [logs, readme] = await Promise.all([
            snapshotLogs(),
            readFile(join(appPaths.resources, 'docs/diagnostics/README.md'), 'utf8'),
        ])
        const traffic = await bandcamp.diagnostics(null)
        const data = traffic.data
        // Finished import snapshots are immutable. Copy the live buckets, decisions
        // and requests synchronously before yielding to the next collector update.
        if (data)
            traffic.data = {
                history: data.history.map(row => (row.kind === 'traffic' ? { ...row } : row)),
                requests: selection.includeRequests ? data.requests.map(row => ({ ...row })) : [],
                decisions: selection.includeRequests ? data.decisions.map(row => ({ ...row })) : [],
            }
        preview.signal.throwIfAborted()
        const report = await buildReport(
            selection,
            {
                logs: { ...logs, advanced: logs.advanced || latestSequence() !== cutoff },
                traffic,
                sessionId,
                readme,
                version: environment.version,
                platform: process.platform,
                identify: releaseUrlId,
            },
            preview.signal,
        )
        preview.signal.throwIfAborted()
        preview.report = report
        return report.preview
    } catch {
        preview.dispose()
        throw new Error('Report unavailable')
    } finally {
        preparing = false
    }
})
function find(frame: WebFrameMain | null, id: string) {
    return current && current.owner === frame && current.report?.preview.id === id ? current : undefined
}
handle(viewerRequests.reportPage, (event, { id, index }) => {
    const page = find(event.senderFrame, id)?.report?.pages[index]
    if (!page) throw new Error('Page unavailable')
    return page
})
handle(viewerRequests.discardReport, (event, id) => find(event.senderFrame, id)?.dispose())
handle(viewerRequests.saveReport, async (event, id): Promise<SaveOutcome> => {
    const preview = find(event.senderFrame, id)
    const viewer = diagnosticsWindow()
    if (!preview?.report || preview.saving || !viewer) return 'unavailable'
    preview.saving = true
    try {
        const { appPaths } = await import('../app-env')
        preview.signal.throwIfAborted()
        const result = await dialog.showSaveDialog(viewer, {
            title: 'Save diagnostic report',
            defaultPath: 'Release-Maestro-report.jsonl',
            filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
            properties: ['showOverwriteConfirmation', 'createDirectory'],
        })
        if (result.canceled) return 'cancelled'
        await writeReport(
            result.filePath,
            preview.report.pages,
            [appPaths.log, appPaths.data, appPaths.config, appPaths.cache, appPaths.temp],
            preview.signal,
        )
        return 'saved'
    } catch {
        return 'failed'
    } finally {
        preview.saving = false
    }
})
