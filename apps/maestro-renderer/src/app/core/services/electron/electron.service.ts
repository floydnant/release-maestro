import { Injectable } from '@angular/core'
import type { DesktopApi } from '@release-maestro/core'

declare global {
    interface Window {
        maestro?: DesktopApi
    }
}

@Injectable({
    providedIn: 'root',
})
export class ElectronService {
    get api(): DesktopApi {
        if (!window.maestro) throw new Error('Desktop API is unavailable')
        return window.maestro
    }

    /** Absolute filesystem path of a dragged-and-dropped file/folder, or null. */
    getPathForFile(file: File): string | null {
        try {
            return window.maestro?.getPathForFile(file) ?? null
        } catch {
            return null
        }
    }

    get isElectron(): boolean {
        return !!window.maestro
    }

    get platform(): string | undefined {
        return window.maestro?.platform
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
