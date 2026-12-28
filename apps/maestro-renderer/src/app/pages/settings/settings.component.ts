import { ElectronService } from '../../core/services/electron/electron.service'
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core'
import { Router, RouterModule } from '@angular/router'
import { HlmDialogImports } from '@spartan-ng/helm/dialog'
import { HlmSidebarImports } from '@spartan-ng/helm/sidebar'
import { webEnv } from '../../../environments/environment'

/**
 * The settings dialog. It lives in the root `modal` outlet, so opening and closing it are route
 * changes: Back closes it, and each section has a URL.
 */
@Component({
    selector: 'app-settings',
    imports: [RouterModule, HlmDialogImports, HlmSidebarImports],
    templateUrl: './settings.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsComponent {
    private readonly router = inject(Router)

    readonly electron = inject(ElectronService)
    readonly unavailable = signal('')
    async openSupport(target: 'viewer' | 'folder') {
        this.unavailable.set('')
        try {
            if (target === 'viewer') await this.electron.api.openDiagnostics()
            else await this.electron.api.openLogFolder()
        } catch {
            this.unavailable.set(target === 'viewer' ? 'Diagnostics' : 'the folder')
        }
    }
    readonly showDevelopmentSettings = !webEnv.production

    /** Escape, the backdrop and the close button dismiss the dialog; leaving the route follows. */
    close() {
        void this.router.navigate([{ outlets: { modal: null } }])
    }
}
