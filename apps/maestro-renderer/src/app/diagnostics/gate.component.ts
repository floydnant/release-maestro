import { DatePipe, DecimalPipe } from '@angular/common'
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core'
import { delayLabels, type BandcampView } from '@release-maestro/core'
import { HlmButton } from '@spartan-ng/helm/button'
import { IconComponent } from '../shared/components/icon/icon.component'

@Component({
    selector: 'app-gate',
    imports: [DatePipe, DecimalPipe, HlmButton, IconComponent],
    templateUrl: './gate.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
    host: { class: 'grid gap-5 tabular-nums' },
})
export class GateComponent {
    readonly view = input.required<BandcampView>()
    readonly inspect = output<string>()
    readonly delayLabels = delayLabels
}
