import { shell } from 'electron'

import { createMainLogger } from './logging/logger'

const log = createMainLogger('external-url')
const externalUrlProtocols = new Set(['http:', 'https:'])

const isSafeExternalUrl = (url: string) => {
    try {
        return externalUrlProtocols.has(new URL(url).protocol)
    } catch {
        return false
    }
}

/**
 * Opens a URL outside the app; the `open-url` IPC, popups and cross-origin navigation all use it.
 * Only HTTP(S) URLs pass, since `shell.openExternal` hands any other scheme to a local handler.
 */
export const openUrlInNativeBrowser = (url: string) => {
    if (!isSafeExternalUrl(url)) {
        log.warn('external-url.refused')
        return
    }

    void shell.openExternal(url).catch(error => {
        log.error('external-url.open.failed', error)
    })
}
