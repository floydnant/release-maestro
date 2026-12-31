import {
    afterRenderEffect,
    ChangeDetectionStrategy,
    Component,
    computed,
    effect,
    ElementRef,
    inject,
    signal,
    viewChild,
} from '@angular/core'
import { LibraryFolderValidation, LibraryScanTerminalResult } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCard } from '@spartan-ng/helm/card'
import { HlmOverflowTooltip, HlmTooltip } from '@spartan-ng/helm/tooltip'
import { ElectronService } from '../../../core/services'
import { LibraryService } from '../../../core/services/library.service'
import { FolderListComponent } from '../../../shared/components/folder-list/folder-list.component'
import { IconComponent } from '../../../shared/components/icon/icon.component'
import { ProgressRingComponent } from '../../../shared/components/progress-ring/progress-ring.component'
import {
    formatDateRelative,
    formatTrackCount,
    splitPathBaseName,
} from '../../../shared/utils/formatting.utils'
import { createRendererLogger } from '../../../core/logging/logger'

const log = createRendererLogger('library-settings')

const OUTCOME_LABELS: Record<LibraryScanTerminalResult['outcome'], string> = {
    completed: 'Completed',
    cancelled: 'Cancelled',
    failed: 'Failed',
}

/**
 * Minimal library management: stage folder edits, then "Save and rescan" persists
 * them and kicks off a rescan (which also flags songs under removed folders as
 * no longer present — rows are kept, only marked not-present). Also surfaces the
 * latest terminal scan result of this session, including per-file failures.
 */
@Component({
    selector: 'app-library-settings',
    imports: [
        IconComponent,
        ProgressRingComponent,
        FolderListComponent,
        HlmButton,
        HlmCard,
        HlmOverflowTooltip,
        HlmTooltip,
    ],
    templateUrl: './library-settings.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LibrarySettingsComponent {
    private readonly electronService = inject(ElectronService)
    readonly library = inject(LibraryService)
    private readonly addFoldersButton = viewChild.required<ElementRef<HTMLButtonElement>>('addFoldersButton')
    private readonly saveButton = viewChild.required<ElementRef<HTMLButtonElement>>('saveButton')

    readonly folders = signal<string[]>([])
    private readonly savedFolders = signal<string[]>([])
    readonly saveInFlight = signal(false)
    readonly actionError = signal<string | null>(null)
    readonly folderValidations = signal<LibraryFolderValidation[]>([])
    private validationToken = 0
    /** Scan whose completion already refreshed the last-scan panel. */
    private refreshedScanId: number | null = null

    readonly isDirty = computed(() => {
        const folders = this.folders()
        const saved = this.savedFolders()
        return folders.length !== saved.length || folders.some((folder, i) => folder !== saved[i])
    })

    /** Terminal result of the most recent scan in this app session. */
    readonly terminal = computed(() => this.library.scanStatus()?.terminal ?? null)

    /**
     * Folders the last scan could not reach. Their tracks were reconciled as missing,
     * so the count is only explicable alongside this list.
     */
    readonly unavailableFoldersText = computed(() => {
        const unavailable = this.terminal()?.unavailableFolders ?? []
        if (unavailable.length === 0) return null
        return `Could not reach ${unavailable.join(', ')} — tracks under ${
            unavailable.length === 1 ? 'it' : 'them'
        } are marked missing until the folder is back.`
    })

    readonly terminalSummaryText = computed(() => {
        const terminal = this.terminal()
        if (!terminal) return null
        const failed = terminal.discoveryFailureCount + terminal.readFailureCount
        const parts = [
            `${terminal.discovered} file${terminal.discovered === 1 ? '' : 's'} found`,
            `${terminal.imported} imported`,
        ]
        if (terminal.refreshTotal) parts.push(`${terminal.refreshTotal} selected for metadata refresh`)
        if (terminal.missing) parts.push(`${terminal.missing} missing`)
        if (failed) parts.push(`${failed} failed`)
        if (terminal.coverFailureCount)
            parts.push(
                `${terminal.coverFailureCount} artwork cache failure${terminal.coverFailureCount === 1 ? '' : 's'}`,
            )
        if (terminal.normalizationIssues) {
            parts.push(`${formatTrackCount(terminal.normalizationIssues, null)} with tag issues`)
        }
        return `${OUTCOME_LABELS[terminal.outcome]} ${formatDateRelative(
            new Date(terminal.finishedAt),
        )} · ${parts.join(', ')}`
    })

    readonly lastScanText = computed(() => {
        const lastScan = this.library.lastScan()
        if (!lastScan) return null
        // `total` is the number of files seen by the scan; `count` would only be
        // the tracks (re-)ingested, which is 0 on a no-op rescan.
        const parts = [formatTrackCount(lastScan.total, null)]
        if (lastScan.refreshTotal) parts.push(`${lastScan.refreshTotal} selected for metadata refresh`)
        if (lastScan.new) parts.push(`${lastScan.new} new`)
        if (lastScan.changed) parts.push(`${lastScan.changed} changed`)
        if (lastScan.missing) parts.push(`${lastScan.missing} missing`)
        if (lastScan.errors) parts.push(`${lastScan.errors} failed`)
        if (lastScan.coverFailureCount)
            parts.push(
                `${lastScan.coverFailureCount} artwork cache failure${lastScan.coverFailureCount === 1 ? '' : 's'}`,
            )
        if (lastScan.normalizationIssues) {
            parts.push(`${formatTrackCount(lastScan.normalizationIssues, null)} with tag issues`)
        }
        return `${formatDateRelative(new Date(lastScan.finishedAt))} · ${parts.join(', ')}`
    })

    constructor() {
        void this.loadFolders()

        afterRenderEffect(() => {
            if (this.actionError() && document.activeElement === document.body) {
                this.saveButton().nativeElement.focus()
            }
        })

        // Refresh the last-scan panel when a scan finishes — once per scan, since the
        // refresh itself feeds the signal this effect reads.
        effect(() => {
            const status = this.library.scanStatus()
            if (status?.terminal?.outcome !== 'completed') return
            if (this.refreshedScanId === status.scanId) return
            this.refreshedScanId = status.scanId
            void this.library.refreshSnapshot()
        })

        // Re-validate the staged folders whenever they change. Advisory only: an
        // unreachable folder is reported, never a blocker (ADR 0003) — rescanning
        // with a drive unplugged is exactly how its tracks get marked missing.
        effect(() => {
            const folders = this.folders()
            const token = ++this.validationToken
            if (folders.length === 0 || !this.electronService.isElectron) {
                this.folderValidations.set([])
                return
            }
            void this.library.validateFolders(folders).then(validations => {
                if (token === this.validationToken) this.folderValidations.set(validations)
            })
        })
    }

    private async loadFolders(): Promise<void> {
        if (!this.electronService.isElectron) return
        const settings = await this.electronService.api.getSettings()
        const folders = settings.library?.folders ?? []
        this.folders.set(folders)
        this.savedFolders.set(folders)
    }

    /** "Reveal in Finder" on macOS, the generic wording everywhere else. */
    readonly revealLabel =
        this.electronService.platform === 'darwin' ? 'Reveal in Finder' : 'Show in file manager'

    folderParent(path: string): string {
        return splitPathBaseName(path).parent
    }

    folderName(path: string): string {
        return splitPathBaseName(path).base || path
    }

    async addFolders(): Promise<void> {
        const picked = await this.library.pickFolders()
        if (!picked?.length) return
        this.addPaths(picked)
    }

    addPaths(paths: string[]): void {
        if (paths.length === 0) return
        this.folders.update(folders => [...new Set([...folders, ...paths])])
    }

    removeFolder(folder: string): void {
        this.folders.update(folders => folders.filter(f => f !== folder))
    }

    /** Open the OS file manager on a failed file, so the user can inspect it. */
    revealFile(path: string): void {
        void this.electronService.revealInFileManager(path)
    }

    cancelScan(event: MouseEvent): void {
        if (event.currentTarget === document.activeElement) {
            this.addFoldersButton().nativeElement.focus({ preventScroll: true })
        }
        this.library.cancelScan()
    }

    async saveAndRescan(): Promise<void> {
        if (this.saveInFlight() || this.library.isScanning()) return
        this.saveInFlight.set(true)
        this.actionError.set(null)
        const folders = this.folders()
        let saving = this.isDirty()
        try {
            if (saving) {
                await this.library.saveFolders(folders)
                this.savedFolders.set(folders)
                saving = false
            }
            if (folders.length > 0) await this.library.startScan('manual')
        } catch (error) {
            log.error(saving ? 'library.folders.save.failed' : 'library.scan.start.failed', error)
            this.actionError.set(
                saving ? 'Could not save your library folders.' : 'Could not start the library scan.',
            )
        } finally {
            this.saveInFlight.set(false)
        }
    }
}
