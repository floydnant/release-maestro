import type { MainIpcContract, RendererIpcContract } from './app-ipc.contract'
import type { EventChannels, PayloadArgs, PayloadOf, RequestChannels, ResponseOf } from './ipc-contract'

export const desktopRequests = {
    minimizeWindow: 'window-minimize',
    toggleMaximizeWindow: 'window-toggle-maximize',
    closeWindow: 'window-close',
    getAppVersion: 'get-app-version',
    openUrl: 'open-url',
    revealInFileManager: 'reveal-in-file-manager',
    getSettings: 'get-settings',
    setSettings: 'set-settings',
    patchSettings: 'patch-settings',
    triggerEmailImport: 'trigger-email-import',
    loadFeed: 'load-feed',
    hasFeed: 'has-feed',
    markFeedItemViewed: 'mark-feed-item-viewed',
    pickFolders: 'library:pick-folders',
    validateFolders: 'library:validate-folders',
    startScan: 'library:start-scan',
    getScanStatus: 'library:get-scan-status',
    queryArtists: 'library:query-artists',
    getArtistDetail: 'library:get-artist-detail',
    queryArtistRecordLabels: 'library:query-artist-record-labels',
    queryGenres: 'library:query-genres',
    getGenreDetail: 'library:get-genre-detail',
    queryGenreRelated: 'library:query-genre-related',
    queryRecordLabels: 'library:query-record-labels',
    getRecordLabelDetail: 'library:get-record-label-detail',
    queryRecordLabelArtists: 'library:query-record-label-artists',
    querySongs: 'library:query-songs',
    describeSongFilter: 'library:describe-song-filter',
    queryAlbums: 'library:query-albums',
    describeAlbumFilter: 'library:describe-album-filter',
    getAlbumDetail: 'library:get-album-detail',
} as const satisfies Record<string, RequestChannels<MainIpcContract>>

export const desktopDebugRequests = {
    pingMetadata: 'metadata:ping',
    readMetadata: 'metadata:read',
    writeMetadata: 'metadata:write',
} as const satisfies Record<string, RequestChannels<MainIpcContract>>

export const desktopCommands = {
    cancelEmailImport: 'email-import-abort',
    cancelScan: 'library:cancel-scan',
} as const satisfies Record<string, EventChannels<MainIpcContract>>

export const desktopSubscriptions = {
    onEmailImportProgress: 'email-import-progress',
    onScanStatus: 'library:scan-status',
} as const satisfies Record<string, EventChannels<RendererIpcContract>>

type DesktopRequests<T extends Record<string, RequestChannels<MainIpcContract>>> = {
    [K in keyof T]: (
        ...args: PayloadArgs<PayloadOf<MainIpcContract[T[K]]>>
    ) => Promise<ResponseOf<MainIpcContract[T[K]]>>
}

export type DesktopApi = DesktopRequests<typeof desktopRequests> & {
    [K in keyof typeof desktopCommands]: (
        ...args: PayloadArgs<PayloadOf<MainIpcContract[(typeof desktopCommands)[K]]>>
    ) => void
} & {
    [K in keyof typeof desktopSubscriptions]: (
        listener: (payload: PayloadOf<RendererIpcContract[(typeof desktopSubscriptions)[K]]>) => void,
    ) => () => void
} & {
    readonly platform: string
    getPathForFile(file: File): string | null
    readonly debug?: DesktopRequests<typeof desktopDebugRequests>
}
