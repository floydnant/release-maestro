import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, signal } from '@angular/core'
import type { DesktopApi } from '@release-maestro/core'
import { HlmSidebarImports } from '@spartan-ng/helm/sidebar'
import { HlmTooltip } from '@spartan-ng/helm/tooltip'
import { IconComponent } from '../../shared/components/icon/icon.component'

@Component({
    selector: 'app-log-folder-actions',
    imports: [HlmSidebarImports, HlmTooltip, IconComponent],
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
                    <button
                        hlmSidebarMenuAction
                        aria-label="Copy log folder path"
                        [hlmTooltip]="state() === 'copied' ? 'Path copied' : 'Copy log folder path'"
                        type="button"
                        (click)="run('copy')"
                        [attr.aria-disabled]="state() === 'busy'"
                    >
                        <app-icon
                            [name]="state() === 'copied' ? 'check' : 'copy'"
                            size="16"
                            aria-hidden="true"
                        />
                    </button>
                </li>
            </ul>
            <p role="status" class="sr-only">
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

    private readonly destroyRef = inject(DestroyRef)
    private reset?: ReturnType<typeof setTimeout>

    constructor() {
        this.destroyRef.onDestroy(() => clearTimeout(this.reset))
    }

    async run(action: 'open' | 'copy') {
        if (this.state() === 'busy') return
        clearTimeout(this.reset)
        this.state.set('busy')
        try {
            if (action === 'open') await this.api().openLogFolder()
            else await this.api().copyLogFolderPath()
            if (this.destroyRef.destroyed) return
            this.state.set(action === 'copy' ? 'copied' : null)
            if (action === 'copy') this.reset = setTimeout(() => this.state.set(null), 2000)
        } catch {
            this.state.set(action === 'open' ? 'openFailed' : 'copyFailed')
        }
    }
}
