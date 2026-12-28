import { Injectable } from '@angular/core'
import type { ViewerApi, DesktopApi, DesktopEventPayloads } from '@release-maestro/core'
import { fromEventPattern, type Observable, share } from 'rxjs'

declare global {
    interface Window {
        maestro?: DesktopApi
        diagnostics?: ViewerApi
    }
}

type EventStreams = {
    readonly [K in keyof DesktopEventPayloads as `${K}$`]: Observable<DesktopEventPayloads[K]>
}

// contextBridge proxies functions and drops class prototypes. Build each RxJS stream
// once on the renderer side so subscribers share the same preload listener.
function rendererApi({
    subscriptions,
    ...methods
}: DesktopApi): Omit<DesktopApi, 'subscriptions'> & EventStreams {
    const events = Object.entries(subscriptions).map(([name, listen]) => {
        const stream = fromEventPattern(listen, (_handler, dispose: () => void) => dispose()).pipe(
            share({ resetOnRefCountZero: true }),
        )
        return [`${name}$`, stream] as const
    })
    return { ...methods, ...(Object.fromEntries(events) as EventStreams) }
}

@Injectable({
    providedIn: 'root',
})
export class ElectronService {
    private readonly desktop = window.maestro && rendererApi(window.maestro)

    get api() {
        if (!this.desktop) throw new Error('Desktop API is unavailable')
        return this.desktop
    }

    /** Absolute filesystem path of a dragged-and-dropped file/folder, or null. */
    getPathForFile(file: File): string | null {
        try {
            return this.desktop?.getPathForFile(file) ?? null
        } catch {
            return null
        }
    }

    get isElectron(): boolean {
        return !!this.desktop
    }

    get platform(): string | undefined {
        return this.desktop?.platform
    }

    async openUrl(url: string) {
        await this.api.openUrl(url)
    }

    /** Show a file or folder in the OS file manager (Finder / Explorer), selected. */
    async revealInFileManager(path: string) {
        await this.api.revealInFileManager(path)
    }

    async minimizeWindow() {
        await this.api.minimizeWindow()
    }

    async toggleMaximizeWindow() {
        return await this.api.toggleMaximizeWindow()
    }

    async closeWindow() {
        await this.api.closeWindow()
    }
}
