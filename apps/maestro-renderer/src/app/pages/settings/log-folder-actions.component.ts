import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core'
import type { DesktopApi } from '@release-maestro/core'
import { HlmSidebarImports } from '@spartan-ng/helm/sidebar'

@Component({
    selector: 'app-log-folder-actions',
    imports: [HlmSidebarImports],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <div hlmSidebarGroup class="px-0">
            <div hlmSidebarGroupLabel id="support-label">Support</div>
            <ul hlmSidebarMenu aria-labelledby="support-label">
                <li hlmSidebarMenuItem>
                    <button
                        hlmSidebarMenuButton
                        type="button"
                        (click)="run('open')"
                        [attr.aria-disabled]="state() === 'busy'"
                    >
                        Open log folder
                    </button>
                </li>
                <li hlmSidebarMenuItem>
                    <button
                        hlmSidebarMenuButton
                        type="button"
                        (click)="run('copy')"
                        [attr.aria-disabled]="state() === 'busy'"
                    >
                        Copy log folder path
                    </button>
                </li>
            </ul>
            <p role="status" class="px-3 type-body-sm text-content-secondary">
                @if (state() === 'copied') {
                    Path copied.
                }
            </p>
            @if (state() === 'openFailed' || state() === 'copyFailed') {
                <p role="alert" class="px-3 type-body-sm text-content-danger">
                    {{ state() === 'openFailed' ? 'Could not open the folder.' : 'Could not copy the path.' }}
                    Try again.
                </p>
            }
        </div>
    `,
})
export class LogFolderActionsComponent {
    readonly api = input.required<Pick<DesktopApi, 'openLogFolder' | 'copyLogFolderPath'>>()
    readonly state = signal<'busy' | 'copied' | 'openFailed' | 'copyFailed' | null>(null)

    async run(action: 'open' | 'copy') {
        if (this.state() === 'busy') return
        this.state.set('busy')
        try {
            if (action === 'open') await this.api().openLogFolder()
            else await this.api().copyLogFolderPath()
            this.state.set(action === 'copy' ? 'copied' : null)
        } catch {
            this.state.set(action === 'open' ? 'openFailed' : 'copyFailed')
        }
    }
}
