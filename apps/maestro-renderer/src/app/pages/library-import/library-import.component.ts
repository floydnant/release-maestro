import { NgClass } from '@angular/common'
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
import { Router, RouterModule } from '@angular/router'
import { LibraryFolderValidation, LibraryScanTerminalResult } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCard } from '@spartan-ng/helm/card'
import { HlmProgressImports, ProgressSegmentColor } from '@spartan-ng/helm/progress'
import { ElectronService } from '../../core/services'
import { LibraryService } from '../../core/services/library.service'
import { FolderListComponent } from '../../shared/components/folder-list/folder-list.component'
import { IconComponent } from '../../shared/components/icon/icon.component'
import { ProgressRingComponent } from '../../shared/components/progress-ring/progress-ring.component'
import { ImportMosaicComponent } from './import-mosaic.component'
import { settingsLink } from '../settings/settings-link'
import { createRendererLogger } from '../../core/logging/logger'

const log = createRendererLogger('library-import')

type ImportStep = 'pick' | 'scanning' | 'done'

/**
 * Full-page library onboarding/import flow: choose folders → watch the scan
 * (cover mosaic + live stats) → completion summary. Also reachable later to
 * change folders or re-run an import; resumes into the scanning step when a
 * scan is already running.
 */
@Component({
    selector: 'app-library-import',
    imports: [
        RouterModule,
        HlmProgressImports,
        ProgressRingComponent,
        IconComponent,
        ImportMosaicComponent,
        FolderListComponent,
        NgClass,
        HlmButton,
        HlmCard,
    ],
    templateUrl: './library-import.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'block size-full' },
    styles: `
        /* Two layers over the cover wall, pure black to match its backdrop. A short band along the
           top edge gives the macOS window controls, which sit over the wall, contrast against any
           artwork. A vignette darkens the wall most behind the centered card and least at the window
           edges, so the covers keep their color where nothing sits over them. */
        .mosaic-veil {
            background:
                linear-gradient(to bottom, rgb(0 0 0 / 0.85), rgb(0 0 0 / 0.5) 48px, transparent 120px),
                radial-gradient(
                    ellipse 60% 70% at center,
                    rgb(0 0 0 / 0.85),
                    rgb(0 0 0 / 0.55) 55%,
                    rgb(0 0 0 / 0.15)
                );
        }
    `,
})
export class LibraryImportComponent {
    readonly settingsLink = settingsLink
    private readonly electronService = inject(ElectronService)
    private readonly router = inject(Router)
    readonly library = inject(LibraryService)

    readonly step = signal<ImportStep>('pick')

    /**
     * The cover wall only exists once the scan has sent artwork. Until then (and for libraries
     * without any) the page stays on the canvas like every other screen, rather than going dark
     * behind an empty wall.
     */
    readonly showsCoverWall = computed(() => this.step() !== 'pick' && this.library.mosaicAlbums().length > 0)
    readonly pendingFolders = signal<string[]>([])
    readonly startInFlight = signal(false)
    readonly startFailed = signal(false)
    private readonly continueButton = viewChild<ElementRef<HTMLButtonElement>>('continueButton')
    readonly folderValidations = signal<LibraryFolderValidation[]>([])
    /** Scan this page is following; a completed *older* scan must not flip us to "done". */
    private readonly watchedScanId = signal<number | null>(null)
    private validationToken = 0

    /** Terminal result shown as a banner on the scanning step (cancelled/failed). */
    readonly terminalBanner = computed<LibraryScanTerminalResult | null>(() => {
        const terminal = this.library.scanStatus()?.terminal
        if (!terminal) return null
        return terminal.outcome === 'cancelled' || terminal.outcome === 'failed' ? terminal : null
    })

    readonly progressSegments = computed<{ value: number; color: ProgressSegmentColor }[]>(() => [
        { value: this.library.readProgressPercent(), color: 'content.success' },
    ])

    readonly noFilesFound = computed(() => {
        const terminal = this.library.scanStatus()?.terminal
        return (
            terminal?.outcome === 'completed' &&
            terminal.discovered === 0 &&
            terminal.unavailableFolders.length === 0
        )
    })

    /**
     * Folders the scan could not reach. Validation is advisory, so unavailable
     * folders can be saved deliberately; a folder can also become unavailable
     * between validation and the scan.
     */
    readonly unavailableFoldersText = computed(() => {
        const terminal = this.library.scanStatus()?.terminal
        const unavailable = terminal?.unavailableFolders ?? []
        if (unavailable.length === 0) return null
        const missing = terminal?.missing ?? 0
        return `Could not reach ${unavailable.join(', ')} — ${missing} ${
            missing === 1 ? 'track is' : 'tracks are'
        } marked missing until ${unavailable.length === 1 ? 'the folder is' : 'the folders are'} back.`
    })

    constructor() {
        void this.initialize()

        // Disabling the action while starting a scan drops focus. Respect any new focus.
        afterRenderEffect(() => {
            if (this.startFailed() && document.activeElement === document.body) {
                this.continueButton()?.nativeElement.focus()
            }
        })

        // Follow the running scan into the done step while the user is watching.
        effect(() => {
            const status = this.library.scanStatus()
            if (!status || status.scanId !== this.watchedScanId()) return
            if (this.step() === 'scanning' && status.terminal?.outcome === 'completed') {
                this.step.set('done')
            }
        })

        // Re-validate the selection whenever it changes. Advisory only — nothing
        // waits on or blocks on the result (ADR 0003), so a pending validation can
        // never gate the import.
        effect(() => {
            const folders = this.pendingFolders()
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

    private async initialize(): Promise<void> {
        // The picker is usable while either request is pending. Keep folders added in the meantime.
        if (this.electronService.isElectron) {
            const settings = await this.electronService.ipcRenderer.invoke('get-settings')
            this.addPaths(settings.library?.folders ?? [])
        }
        await this.library.synced
        if (this.library.isScanning()) {
            this.watchedScanId.set(this.library.scanStatus()?.scanId ?? null)
            this.step.set('scanning')
        }
    }

    async addFolders(): Promise<void> {
        const picked = await this.library.pickFolders()
        if (!picked?.length) return
        this.addPaths(picked)
    }

    removeFolder(folder: string): void {
        this.pendingFolders.update(folders => folders.filter(f => f !== folder))
    }

    addPaths(paths: string[]): void {
        if (paths.length === 0) return
        this.pendingFolders.update(folders => [...new Set([...folders, ...paths])])
    }

    async startImport(): Promise<void> {
        const folders = this.pendingFolders()
        if (this.startInFlight() || (this.step() === 'pick' && folders.length === 0)) return
        this.startInFlight.set(true)
        this.startFailed.set(false)
        try {
            if (this.step() === 'pick') await this.library.saveFolders(folders)
            const status = await this.library.startScan('onboarding')
            this.watchedScanId.set(status.scanId)
            this.step.set('scanning')
        } catch (error) {
            log.error('library.import.start.failed', error)
            this.step.set('pick')
            this.startFailed.set(true)
        } finally {
            this.startInFlight.set(false)
        }
    }

    cancelScan(): void {
        this.library.cancelScan()
    }

    backToFolders(): void {
        this.step.set('pick')
    }

    async skip(): Promise<void> {
        await this.library.setOnboardingSkipped()
        await this.router.navigate(['/home'])
    }

    async finish(): Promise<void> {
        await this.router.navigate(['/home'])
    }
}
