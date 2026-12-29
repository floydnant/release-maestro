import { DatePipe, DecimalPipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core'
import type { RecentRequest } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { HlmCollapsibleImports } from '@spartan-ng/helm/collapsible'
import { HlmOverflowTooltip } from '@spartan-ng/helm/tooltip'
import { IconComponent } from '../shared/components/icon/icon.component'

@Component({
    selector: 'app-request-row',
    imports: [DatePipe, DecimalPipe, HlmButton, HlmCollapsibleImports, HlmOverflowTooltip, IconComponent],
    templateUrl: './request-row.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RequestRowComponent {
    readonly request = input.required<RecentRequest>()
    readonly links = computed(() => {
        const { url, redirectTo } = this.request()
        return (redirectTo ? [url, redirectTo] : [url]).map(raw => ({
            raw,
            url: raw ? URL.parse(raw) : null,
        }))
    })
    readonly openImport = output<string>()
    readonly operation = computed(() => {
        const row = this.request()
        // 429 warnings identify the exact chain. Other failures belong to
        // the enclosing import or to the feed card that failed to hydrate.
        return row.status === 429 ? 'chain ' + row.chainId : (row.importId ?? row.itemId)
    })
    readonly logs = output<string>()
}
