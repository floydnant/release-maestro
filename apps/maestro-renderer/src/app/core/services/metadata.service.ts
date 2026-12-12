import { inject, Injectable } from '@angular/core'
import type { PingResult, SongMetadata, SongMetadataUpdate } from '@release-maestro/core'
import { ElectronService } from './electron/electron.service'

/**
 * Typed renderer-side bridge to the music-metadata engine running in the Electron
 * main process, for the development console.
 * Library scans live in LibraryService (see LibraryScanService in the main process).
 */
@Injectable({
    providedIn: 'root',
})
export class MetadataService {
    private electronService = inject(ElectronService)

    private get debugApi() {
        const debug = this.electronService.api.debug
        if (!debug) throw new Error('Desktop metadata tools are available only in development')
        return debug
    }

    ping(): Promise<PingResult> {
        return this.debugApi.pingMetadata()
    }

    readFile(path: string): Promise<SongMetadata | null> {
        return this.debugApi.readMetadata({ path })
    }

    writeTags(path: string, update: SongMetadataUpdate): Promise<SongMetadata> {
        return this.debugApi.writeMetadata({ path, update })
    }
}
