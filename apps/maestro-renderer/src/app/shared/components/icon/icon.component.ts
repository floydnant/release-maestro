import { ChangeDetectionStrategy, Component, input } from '@angular/core'
import { NgIcon, provideIcons } from '@ng-icons/core'
import {
    octAlert,
    octBug,
    octCopy,
    octDownload,
    octInfo,
    octSync,
    octCheckCircleFill,
    octCheck,
    octChevronDown,
    octGear,
    octChevronLeft,
    octChevronRight,
    octChevronUp,
    octDash,
    octFileDirectory,
    octFileDirectoryFill,
    octFileDirectoryOpenFill,
    octLinkExternal,
    octPlus,
    octScreenFull,
    octScreenNormal,
    octSearch,
    octSortAsc,
    octSortDesc,
    octTriangleDown,
    octTriangleUp,
    octUnlink,
    octX,
    octXCircleFill,
} from '@ng-icons/octicons'
import {
    solarAlarmSleepBold,
    solarMusicNoteBold,
    solarPauseBold,
    solarPlayBold,
} from '@ng-icons/solar-icons/bold'
import { solarAlarmSleep } from '@ng-icons/solar-icons/outline'
import { semanticColor, SemanticColorIdentifier } from '../../design-tokens.generated'

const icons = {
    alert: octAlert,
    bug: octBug,
    copy: octCopy,
    download: octDownload,
    info: octInfo,
    refresh: octSync,
    check: octCheck,
    chevronDown: octChevronDown,
    settings: octGear,
    chevronUp: octChevronUp,
    success: octCheckCircleFill,
    windowMinimize: octDash,
    folder: octFileDirectory,
    folderFilled: octFileDirectoryFill,
    folderOpen: octFileDirectoryOpenFill,
    add: octPlus,
    windowMaximize: octScreenFull,
    windowRestore: octScreenNormal,
    search: octSearch,
    sortDescending: octTriangleDown,
    sortAscending: octTriangleUp,
    sortOrderDescending: octSortDesc,
    sortOrderAscending: octSortAsc,
    missingSong: octUnlink,
    externalLink: octLinkExternal,
    unavailableAlbum: octUnlink,
    close: octX,
    error: octXCircleFill,
    play: solarPlayBold,
    pause: solarPauseBold,
    snooze: solarAlarmSleep,
    snoozeFilled: solarAlarmSleepBold,
    musicNote: solarMusicNoteBold,
    navigationBack: octChevronLeft,
    navigationForward: octChevronRight,
} satisfies Record<string, string>
export type IconIdentitfier = keyof typeof icons

@Component({
    selector: 'app-icon',
    imports: [NgIcon],
    template: `
        <ng-icon [name]="name()" [color]="color()" [strokeWidth]="strokeWidth()" [size]="size()"></ng-icon>
    `,
    changeDetection: ChangeDetectionStrategy.OnPush,
    viewProviders: [provideIcons(icons)],
    host: {
        class: 'inline-flex items-center justify-center',
    },
})
export class IconComponent {
    name = input.required<IconIdentitfier>()
    color = input<string | undefined, SemanticColorIdentifier | undefined>(undefined, {
        transform: value => value && semanticColor(value),
    })
    strokeWidth = input<number | undefined>()
    size = input<string>('')
}
