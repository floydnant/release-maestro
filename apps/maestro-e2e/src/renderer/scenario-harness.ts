import type { Page } from '@playwright/test'
import {
    AlbumDetail,
    AlbumFilterDescription,
    AlbumRow,
    AlbumWindowResult,
    AppSettings,
    BandcampFan,
    type DesktopApi,
    desktopRequests,
    desktopDebugRequests,
    desktopCommands,
    desktopSubscriptions,
    FeedLoadError,
    HydratedFeedItem,
    type IpcOperationOfKind,
    mergeSettingsPatch,
    QueryAlbumsRequest,
    QuerySongsRequest,
    SongFilterDescription,
    SongRow,
    SongWindowResult,
} from '@release-maestro/core'
import { audioFixtureUrl } from '../fixtures/audio.fixture'
import {
    coverArtDataUrl,
    coverArtSvg,
    FIXTURE_COVER_ROOT,
    fixtureCoverUrl,
    installFixtureCoverArt,
} from '../fixtures/cover-art.fixture'
import { createScenarioRuntime } from './scenario-runtime'

type MainIpcChannel = IpcOperationOfKind<'request' | 'command'>['channel']
type RendererIpcChannel = IpcOperationOfKind<'event'>['channel']

type IpcPayload = unknown
type ScenarioSerializedValue = string

export type IpcCall = {
    id: number
    channel: string
    payload: IpcPayload
}

export type ScenarioBehavior =
    | { kind: 'resolve'; value?: IpcPayload }
    | { kind: 'set-settings' }
    | { kind: 'patch-settings' }
    | { kind: 'reject'; message: string; userFacingMessage?: string }
    | { kind: 'pending' }
    | { kind: 'sequence'; steps: ScenarioBehavior[]; fallback?: ScenarioBehavior }
    /**
     * Answer by calling back into the test, with the request payload.
     *
     * Everything above says *how a call settles*; this says *what the answer contains*,
     * computed rather than canned. A static value cannot answer a request that varies:
     * a windowed list asks for a different slice on every scroll, and a fixture that
     * ignores the offset can only prove the table asked correctly, never that it
     * rendered what came back.
     *
     * The responder itself lives in the test, in Node — see {@link ScenarioResponder}
     * and `respond()`. The name is what crosses into the page, because the harness is
     * installed through `addInitScript` and a function cannot be serialised into it.
     */
    | { kind: 'respond'; responder: string }

/**
 * A responder registered with `respond()`, run in Node with the request payload.
 *
 * Being in Node is the point: it can use `createSongRow` and the real `SongWindowResult`
 * type, rather than a hand-written literal inlined into the injected script that nothing
 * type-checks against the contract.
 */
export type ScenarioResponder<TRequest = unknown, TResponse = unknown> = (
    request: TRequest,
) => TResponse | Promise<TResponse>

export type RendererScenario = {
    handlers: Record<string, ScenarioBehavior>
}

type ScenarioState = {
    handlers: Record<string, ScenarioBehavior>
    settings: AppSettings
    calls: IpcCall[]
    nextCallId: number
    pending: Record<
        string,
        {
            callId: number
            channel: string
            resolve: (value?: unknown) => void
            reject: (error: Error) => void
        }[]
    >
}

declare global {
    interface Window {
        maestro: DesktopApi
        /**
         * Bridge to a responder running in Node. Installed by `respond()` via
         * `page.exposeFunction`, which is what lets a scenario answer with real code
         * instead of a value serialised in ahead of time.
         */
        __maestroRespond: (
            responder: string,
            request: ScenarioSerializedValue,
        ) => Promise<ScenarioSerializedValue>
        __maestroScenario: {
            calls: (channel?: string) => IpcCall[]
            lastCall: (channel: string) => IpcCall | undefined
            setHandler: (channel: string, behavior: ScenarioBehavior) => void
            resolvePending: (channel: string, value?: IpcPayload) => void
            rejectPending: (channel: string, message: string) => void
            resolveAllPending: (channel: string, value?: IpcPayload) => void
            emit: (channel: string, payload?: IpcPayload) => void
            deserialize: (value: ScenarioSerializedValue) => unknown
            serialize: (value: unknown) => ScenarioSerializedValue
            isBehavior: ReturnType<typeof createScenarioRuntime>['isScenarioBehavior']
        }
    }
}

const { serializeScenarioValue, parseScenarioValue, isIpcCall, isIpcCalls } = createScenarioRuntime()

const EMPTY_FILTER_DESCRIPTION: SongFilterDescription = {
    artists: [],
    genres: [],
    recordLabels: [],
    albums: [],
}

const EMPTY_ALBUM_FILTER_DESCRIPTION: AlbumFilterDescription = {
    albumArtists: [],
    recordLabels: [],
    genres: [],
}

const defaultScenario = (): RendererScenario => ({
    handlers: {
        'window-minimize': { kind: 'resolve' },
        'window-toggle-maximize': { kind: 'resolve', value: false },
        'window-close': { kind: 'resolve' },
        'diagnostics:log': { kind: 'resolve' },
        'diagnostics:import': { kind: 'resolve' },
        'diagnostics:open': { kind: 'resolve' },
        'diagnostics:open-folder': { kind: 'resolve' },
        'get-app-version': { kind: 'resolve', value: '0.0.0-scenario' },
        'open-url': { kind: 'resolve' },
        // A configured library keeps the onboarding route guard from redirecting
        // scenario navigations to /import.
        'get-settings': {
            kind: 'resolve',
            value: {
                library: { folders: ['/scenario/music'] },
                emailPluginConfig: {},
            } satisfies AppSettings,
        },
        'set-settings': { kind: 'set-settings' },
        'patch-settings': { kind: 'patch-settings' },
        'trigger-email-import': { kind: 'resolve' },
        'load-feed': { kind: 'resolve', value: [] },
        // No previews: links show their URLs.
        'load-link-previews': { kind: 'resolve', value: {} },
        'has-feed': { kind: 'resolve', value: false },
        'mark-feed-item-viewed': { kind: 'resolve' },
        'reload-feed-items': { kind: 'resolve', value: [] },
        'metadata:ping': { kind: 'resolve', value: { ok: true } },
        'metadata:read': { kind: 'resolve', value: null },
        'metadata:write': { kind: 'resolve' },
        'library:get-scan-status': {
            kind: 'resolve',
            value: { status: null, albums: [], lastScan: null },
        },
        'library:validate-folders': { kind: 'resolve', value: [] },
        'library:pick-folders': { kind: 'resolve', value: null },
        'library:query-songs': {
            kind: 'resolve',
            value: { rows: [], offset: 0, total: 0, metadata: { discGroups: [] } } satisfies SongWindowResult,
        },
        'library:describe-song-filter': {
            kind: 'resolve',
            value: EMPTY_FILTER_DESCRIPTION,
        },
        'library:query-albums': {
            kind: 'resolve',
            value: { rows: [], offset: 0, total: 0 } satisfies AlbumWindowResult,
        },
        'library:describe-album-filter': {
            kind: 'resolve',
            value: EMPTY_ALBUM_FILTER_DESCRIPTION,
        },
        'library:get-album-detail': { kind: 'resolve', value: null },
        'library:query-artists': { kind: 'resolve', value: { rows: [], offset: 0, total: 0 } },
        'library:get-artist-detail': { kind: 'resolve', value: null },
        'library:query-artist-record-labels': { kind: 'resolve', value: { rows: [], offset: 0, total: 0 } },
        'library:query-genres': { kind: 'resolve', value: { rows: [], offset: 0, total: 0 } },
        'library:get-genre-detail': { kind: 'resolve', value: null },
        'library:query-genre-related': { kind: 'resolve', value: { rows: [], offset: 0, total: 0 } },
    },
})

const mergeScenario = (base: RendererScenario, override: Partial<RendererScenario>): RendererScenario => ({
    handlers: {
        ...base.handlers,
        ...override.handlers,
    },
})

export const scenarioBuilder = (scenario: Partial<RendererScenario> = {}) => {
    const current = mergeScenario(defaultScenario(), scenario)
    const setHasFeed = (options: { hasFeed?: boolean }, defaultValue: boolean) => {
        current.handlers['has-feed'] = { kind: 'resolve', value: options.hasFeed ?? defaultValue }
    }

    return {
        handler(channel: MainIpcChannel, behavior: ScenarioBehavior) {
            current.handlers[channel] = behavior
            return this
        },
        settings(settings: AppSettings) {
            current.handlers['get-settings'] = { kind: 'resolve', value: settings }
            return this
        },
        feed(items: HydratedFeedItem[], options: { hasFeed?: boolean } = {}) {
            current.handlers['load-feed'] = { kind: 'resolve', value: items }
            setHasFeed(options, items.length > 0)
            return this
        },
        feedLoadPending(options: { hasFeed?: boolean } = {}) {
            current.handlers['load-feed'] = { kind: 'pending' }
            setHasFeed(options, false)
            return this
        },
        feedLoadError(error: FeedLoadError, options: { hasFeed?: boolean } = {}) {
            current.handlers['load-feed'] = { kind: 'resolve', value: error }
            setHasFeed(options, false)
            return this
        },
        feedLoadSequence(steps: ScenarioBehavior[], options: { hasFeed?: boolean } = {}) {
            current.handlers['load-feed'] = { kind: 'sequence', steps }
            setHasFeed(options, false)
            return this
        },
        /**
         * One window of tracks.
         *
         * The harness answers with a fixed value rather than reacting to the requested
         * window, so `total` is stated separately: that is what lets a test set up a
         * library far larger than the rows it hands over, and assert that scrolling
         * asks for a *different* window rather than that the fake windowed correctly.
         */
        songs(
            rows: SongRow[],
            options: Partial<Pick<SongWindowResult, 'total' | 'offset' | 'metadata'>> = {},
        ) {
            current.handlers['library:query-songs'] = {
                kind: 'resolve',
                value: {
                    rows,
                    offset: options.offset ?? 0,
                    total: options.total ?? rows.length,
                    metadata: options.metadata ?? { discGroups: [] },
                } satisfies SongWindowResult,
            }
            return this
        },
        /**
         * Serve whatever window is asked for, out of a catalog of `total` rows titled
         * `Row 0`, `Row 1`, … Use this when the assertion is about what the table
         * *renders*; `songs()` serves one fixed window and is right when the assertion
         * is about what it *requests*.
         */
        songCatalog(page: Page, total: number) {
            current.handlers['library:query-songs'] = respond(
                page,
                'song-catalog',
                songCatalogResponder(total),
            )
            return this
        },
        songFilterDescription(description: Partial<SongFilterDescription>) {
            current.handlers['library:describe-song-filter'] = {
                kind: 'resolve',
                value: { ...EMPTY_FILTER_DESCRIPTION, ...description },
            }
            return this
        },
        /** One window of albums — the grid's counterpart to {@link songs}. */
        albums(rows: AlbumRow[], options: { total?: number; offset?: number } = {}) {
            current.handlers['library:query-albums'] = {
                kind: 'resolve',
                value: {
                    rows,
                    offset: options.offset ?? 0,
                    total: options.total ?? rows.length,
                } satisfies AlbumWindowResult,
            }
            return this
        },
        /**
         * Serve whatever window is asked for, out of a catalog of `total` albums titled
         * `Album 0`, `Album 1`, … Use this when the assertion is about which tiles the
         * grid *renders* at a scroll position; `albums()` serves one fixed window and is
         * right when the assertion is about what it *requests*.
         */
        albumCatalog(page: Page, total: number) {
            current.handlers['library:query-albums'] = respond(
                page,
                'album-catalog',
                albumCatalogResponder(total),
            )
            return this
        },
        albumFilterDescription(description: Partial<AlbumFilterDescription>) {
            current.handlers['library:describe-album-filter'] = {
                kind: 'resolve',
                value: { ...EMPTY_ALBUM_FILTER_DESCRIPTION, ...description },
            }
            return this
        },
        albumDetail(detail: AlbumDetail | null) {
            current.handlers['library:get-album-detail'] = { kind: 'resolve', value: detail }
            return this
        },
        build(): RendererScenario {
            return {
                handlers: { ...current.handlers },
            }
        },
    }
}

export const createHydratedRelease = (overrides: Partial<HydratedFeedItem> = {}): HydratedFeedItem => ({
    id: 'release-1',
    type: 'BANDCAMP.TRALBUM',
    sourceType: 'EMAIL.BANDCAMP_NEW_RELEASE',
    error: null,
    data: {
        releaseUrl: 'https://example.bandcamp.com/album/gecko',
        releaseDate: null,
        emailReceivedAt: new Date('2026-06-20T10:00:00.000Z'),
        isEmailRead: false,
        emailId: 'email-1',
        fans: [],
        releaseName: 'Gecko',
        band: {
            name: 'Shiva Chandra',
            imageUrl: coverArtDataUrl('shiva chandra'),
            location: 'Berlin, Germany',
            bio: 'Quiet electronics and patient melodies.',
            links: [{ url: 'https://example.bandcamp.com', text: 'Bandcamp' }],
        },
        artist: 'Shiva Chandra',
        releaseType: 'album',
        about: 'A small release fixture for renderer scenario tests.',
        links: [],
        unsubscribeUrl: null,
        unsubscribeText: '',
        announcedTrackIndex: null,
        imageUrl: coverArtDataUrl('gecko'),
        iframeUrl: null,
        tracks: [
            {
                title: 'Karasu',
                id: 1,
                artist: 'Shiva Chandra',
                duration: 184,
                titleLink: null,
                albumPreorder: false,
                streamUrl: audioFixtureUrl,
                fans: [],
            },
        ],
    },
    ...overrides,
})

/**
 * A Bandcamp fan with a stand-in profile photo. Pass `imageUrl: null` for a fan without one, or a URL
 * that fails to load to exercise the initials fallback.
 */
export const createBandcampFan = (name: string, overrides: Partial<BandcampFan> = {}): BandcampFan => ({
    name,
    profileUrl: `https://bandcamp.com/${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}`,
    imageUrl: coverArtDataUrl(`fan ${name}`),
    ...overrides,
})

/**
 * One track row, credited to a single artist entity — which is what ingest actually
 * produces today, because it never splits a raw name (MAE-97 owns that). Pass a
 * multi-name `artistText` to get the `Burial & Four Tet` case: still one segment.
 */
export const createSongRow = (overrides: Partial<SongRow> = {}): SongRow => {
    const artistText = overrides.artistText === undefined ? 'Aurora Fields' : overrides.artistText
    return {
        id: 'song-1',
        path: '/scenario/music/dawn.mp3',
        present: true,
        title: 'Dawn',
        // Rows without artwork use the renderer placeholder.
        coverUrl: null,
        artistText,
        artistCredit: artistText ? [{ artistId: 'artist-1', creditedAs: artistText, joinPhrase: '' }] : [],
        albumId: 'album-1',
        albumTitle: 'Daybreak',
        trackNumber: 1,
        discNumber: null,
        genreText: 'Ambient',
        genres: [{ id: 'genre-1', name: 'Ambient' }],
        recordLabelId: 'label-1',
        recordLabelText: 'Kosmische',
        year: 2019,
        bpm: 120,
        musicalKey: '8A',
        duration: 245,
        dateAdded: Date.UTC(2026, 0, 15),
        ...overrides,
    }
}

/** A handful of rows that disagree on every sortable column. */
export const createSongRows = (): SongRow[] => [
    createSongRow({ coverUrl: fixtureCoverUrl('daybreak') }),
    createSongRow({
        id: 'song-2',
        coverUrl: fixtureCoverUrl('afterglow'),
        path: '/scenario/music/dusk.mp3',
        title: 'Dusk',
        artistText: 'Night Cartel',
        artistCredit: [{ artistId: 'artist-2', creditedAs: 'Night Cartel', joinPhrase: '' }],
        albumId: 'album-2',
        albumTitle: 'Afterglow',
        genreText: 'Techno',
        genres: [{ id: 'genre-2', name: 'Techno' }],
        recordLabelId: 'label-2',
        recordLabelText: 'Hardwire',
        year: 2021,
        bpm: 140,
        musicalKey: '4A',
        duration: 372,
        dateAdded: Date.UTC(2026, 1, 3),
    }),
    createSongRow({
        id: 'song-3',
        path: '/scenario/music/void.mp3',
        title: 'Void',
        // Two names, one artist entity — the degenerate credit the table must print
        // verbatim while still addressing an entity.
        artistText: 'Night Cartel & Aurora Fields',
        artistCredit: [{ artistId: 'artist-3', creditedAs: 'Night Cartel & Aurora Fields', joinPhrase: '' }],
        albumId: 'album-2',
        albumTitle: 'Afterglow',
        genreText: 'Techno',
        genres: [{ id: 'genre-2', name: 'Techno' }],
        recordLabelId: 'label-2',
        recordLabelText: 'Hardwire',
        year: 2021,
        bpm: 134,
        musicalKey: '11B',
        duration: 198,
        dateAdded: Date.UTC(2026, 2, 20),
        present: false,
    }),
]

/**
 * One album tile, with stand-in cover art (see `cover-art.fixture`). Pass `coverUrl: null`
 * for the placeholder tile.
 */
export const createAlbumRow = (overrides: Partial<AlbumRow> = {}): AlbumRow => ({
    id: 'album-1',
    title: 'Daybreak',
    coverUrl: fixtureCoverUrl('daybreak'),
    albumArtistText: 'Aurora Fields',
    albumArtists: [{ id: 'artist-1', name: 'Aurora Fields' }],
    year: 2019,
    recordLabelId: 'label-1',
    recordLabelText: 'Kosmische',
    songCount: 9,
    ...overrides,
})

/** A handful of albums that disagree on every sortable column. */
export const createAlbumRows = (): AlbumRow[] => [
    createAlbumRow(),
    createAlbumRow({
        id: 'album-2',
        title: 'Afterglow',
        albumArtistText: 'Night Cartel',
        albumArtists: [{ id: 'artist-2', name: 'Night Cartel' }],
        year: 2021,
        recordLabelId: 'label-2',
        recordLabelText: 'Hardwire',
        songCount: 12,
        coverUrl: fixtureCoverUrl('afterglow'),
    }),
    createAlbumRow({
        id: 'album-3',
        // Everything absent that can be, which is the row the tile's fallbacks are for.
        title: 'Untitled Tape',
        coverUrl: null,
        albumArtistText: null,
        albumArtists: [],
        year: null,
        recordLabelId: null,
        recordLabelText: null,
        songCount: 1,
    }),
]

export const createAlbumDetail = (overrides: Partial<AlbumDetail> = {}): AlbumDetail => ({
    id: 'album-1',
    title: 'Daybreak',
    coverUrl: fixtureCoverUrl('daybreak'),
    albumArtistText: 'Aurora Fields',
    albumArtists: [{ id: 'artist-1', name: 'Aurora Fields' }],
    year: 2019,
    date: '2019-03-01',
    catalogNumber: 'KOS012',
    recordLabelId: 'label-1',
    recordLabelText: 'Kosmische',
    songCount: 2,
    trackTotal: null,
    totalDuration: 617,
    genres: [{ id: 'genre-1', name: 'Ambient' }],
    ...overrides,
})

export const rendererScenarios = {
    albums: {
        empty: () => scenarioBuilder().albums([]).build(),
        withAlbums: () => scenarioBuilder().albums(createAlbumRows()).build(),
        loadPending: () => scenarioBuilder().handler('library:query-albums', { kind: 'pending' }).build(),
        loadError: () =>
            scenarioBuilder()
                .handler('library:query-albums', {
                    kind: 'reject',
                    message: 'Backend failed to query the library',
                    userFacingMessage: 'Could not reach the library',
                })
                .build(),
        detail: () =>
            scenarioBuilder()
                .albumDetail(createAlbumDetail())
                // Numbered against the *order they are served in*, so a page that showed
                // a row's position instead of its tag would read 1, 2 and pass anyway.
                .songs([
                    createSongRow({
                        id: 'song-1',
                        title: 'Dawn',
                        albumId: 'album-1',
                        albumTitle: 'Daybreak',
                        trackNumber: 2,
                    }),
                    createSongRow({
                        id: 'song-2',
                        title: 'Noon',
                        albumId: 'album-1',
                        albumTitle: 'Daybreak',
                        trackNumber: 1,
                    }),
                ])
                .build(),
        /** The album row remains after all its songs were re-keyed — see the detail page's empty state. */
        detailWithoutTracks: () =>
            scenarioBuilder()
                .albumDetail(createAlbumDetail({ songCount: 0 }))
                .songs([])
                .build(),
        detailMissing: () => scenarioBuilder().albumDetail(null).build(),
        detailError: () =>
            scenarioBuilder()
                .handler('library:get-album-detail', {
                    kind: 'reject',
                    message: 'Backend failed to load the album',
                    userFacingMessage: 'Could not reach the library',
                })
                .build(),
    },
    tracks: {
        empty: () => scenarioBuilder().songs([]).build(),
        withSongs: () => scenarioBuilder().songs(createSongRows()).build(),
        loadPending: () => scenarioBuilder().handler('library:query-songs', { kind: 'pending' }).build(),
        loadError: () =>
            scenarioBuilder()
                .handler('library:query-songs', {
                    kind: 'reject',
                    message: 'Backend failed to query the library',
                    userFacingMessage: 'Could not reach the library',
                })
                .build(),
    },
    feed: {
        emptyNoSetup: () => scenarioBuilder().feed([], { hasFeed: false }).build(),
        emptyCaughtUp: () => scenarioBuilder().feed([], { hasFeed: true }).build(),
        loadError: () =>
            scenarioBuilder()
                .feedLoadError({
                    isError: true,
                    name: 'FeedLoadError',
                    message: 'Backend failed to load the release feed',
                    userFacingMessage: 'Could not load releases',
                })
                .build(),
        withOneRelease: () => scenarioBuilder().feed([createHydratedRelease()]).build(),
    },
}

export class RendererScenarioController {
    constructor(private readonly page: Page) {}

    async calls(channel?: string): Promise<IpcCall[]> {
        const serializedCalls = await this.page.evaluate(
            selectedChannel =>
                window.__maestroScenario.serialize(window.__maestroScenario.calls(selectedChannel)),
            channel,
        )
        const calls = parseScenarioValue(serializedCalls)
        if (!isIpcCalls(calls)) throw new Error('Invalid scenario IPC calls')
        return calls
    }

    async lastCall(channel: string): Promise<IpcCall | undefined> {
        const serializedCall = await this.page.evaluate(
            selectedChannel =>
                window.__maestroScenario.serialize(window.__maestroScenario.lastCall(selectedChannel)),
            channel,
        )
        const call = parseScenarioValue(serializedCall)
        if (call !== undefined && !isIpcCall(call)) throw new Error('Invalid scenario IPC call')
        return call
    }

    setHandler(channel: MainIpcChannel, behavior: ScenarioBehavior): Promise<void> {
        const serializedBehavior = serializeScenarioValue(behavior)
        return this.page.evaluate(
            ({ selectedChannel, nextBehavior }) => {
                const behavior = window.__maestroScenario.deserialize(nextBehavior)
                if (!window.__maestroScenario.isBehavior(behavior))
                    throw new Error('Invalid scenario behavior')
                window.__maestroScenario.setHandler(selectedChannel, behavior)
            },
            { selectedChannel: channel, nextBehavior: serializedBehavior },
        )
    }

    updateState(handlers: Partial<Record<MainIpcChannel, ScenarioBehavior>>): Promise<void> {
        const serializedHandlers = serializeScenarioValue(handlers)
        return this.page.evaluate(nextHandlers => {
            const handlers = window.__maestroScenario.deserialize(nextHandlers)
            if (typeof handlers !== 'object' || handlers === null || Array.isArray(handlers)) {
                throw new Error('Invalid scenario handlers')
            }
            for (const [channel, behavior] of Object.entries(handlers)) {
                if (behavior === undefined) continue
                if (!window.__maestroScenario.isBehavior(behavior))
                    throw new Error('Invalid scenario behavior')
                window.__maestroScenario.setHandler(channel, behavior)
            }
        }, serializedHandlers)
    }

    resolvePending(channel: MainIpcChannel, value?: IpcPayload): Promise<void> {
        const serializedValue = value == null ? value : serializeScenarioValue(value)
        return this.page.evaluate(
            ({ selectedChannel, nextValue }) =>
                window.__maestroScenario.resolvePending(
                    selectedChannel,
                    nextValue == null ? nextValue : window.__maestroScenario.deserialize(nextValue),
                ),
            { selectedChannel: channel, nextValue: serializedValue },
        )
    }

    rejectPending(channel: MainIpcChannel, message: string): Promise<void> {
        return this.page.evaluate(
            args => window.__maestroScenario.rejectPending(args.channel, args.message),
            { channel, message },
        )
    }

    /**
     * Resolve every outstanding call on a channel with the same value.
     *
     * Needed where the renderer supersedes its own request — a browse view fetches a
     * guessed window, then a measured one, and `switchMap` abandons the first. With
     * one-at-a-time `resolvePending` the test would settle the abandoned call and
     * wait forever for a render that never comes.
     */
    resolveAllPending(channel: MainIpcChannel, value?: IpcPayload): Promise<void> {
        const serializedValue = value == null ? value : serializeScenarioValue(value)
        return this.page.evaluate(
            ({ selectedChannel, nextValue }) =>
                window.__maestroScenario.resolveAllPending(
                    selectedChannel,
                    nextValue == null ? nextValue : window.__maestroScenario.deserialize(nextValue),
                ),
            { selectedChannel: channel, nextValue: serializedValue },
        )
    }

    emit(channel: RendererIpcChannel, payload?: IpcPayload): Promise<void> {
        const serializedPayload = payload == null ? payload : serializeScenarioValue(payload)
        return this.page.evaluate(
            ({ selectedChannel, nextPayload }) =>
                window.__maestroScenario.emit(
                    selectedChannel,
                    nextPayload == null ? nextPayload : window.__maestroScenario.deserialize(nextPayload),
                ),
            { selectedChannel: channel, nextPayload: serializedPayload },
        )
    }
}

/**
 * Register a responder and return the behavior that reaches it.
 *
 * Must be called before `createRendererScenario`, because `exposeFunction` installs the
 * binding on the page and the scenario's init script expects it to be there. One
 * binding is installed per page and dispatches by name, so several responders can
 * coexist without fighting over it.
 */
export const respond = <TRequest, TResponse>(
    page: Page,
    name: string,
    responder: ScenarioResponder<TRequest, TResponse>,
): ScenarioBehavior => {
    const registry = (responders.get(page) ?? new Map()) as Map<string, ScenarioResponder>
    const isFirst = registry.size == 0
    registry.set(name, responder as ScenarioResponder)
    responders.set(page, registry)

    if (isFirst) {
        // Use the scenario codec in both directions. Playwright's exposed-function transport
        // cannot distinguish a sparse array hole from an explicit undefined element.
        void page.exposeFunction('__maestroRespond', async (target: string, request: string) => {
            const handler = responders.get(page)?.get(target)
            if (!handler) throw new Error(`No scenario responder registered for ${target}`)
            return serializeScenarioValue(await handler(parseScenarioValue(request)))
        })
    }

    return { kind: 'respond', responder: name }
}

const responders = new WeakMap<Page, Map<string, ScenarioResponder>>()

/**
 * A responder serving `library:query-songs` out of a catalog of `total` rows, titled
 * `Row 0`, `Row 1`, … so a test can name the rows it expects at a scroll position.
 *
 * Built from {@link createSongRow} and typed as {@link SongWindowResult}, which is the
 * whole reason this runs in Node.
 */
export const songCatalogResponder =
    (total: number): ScenarioResponder<QuerySongsRequest, SongWindowResult> =>
    request => {
        const offset = Math.max(0, Math.min(request.window.offset, total))
        const count = Math.max(0, Math.min(request.window.limit, total - offset))
        return {
            rows: Array.from({ length: count }, (_row, position) => {
                const index = offset + position
                return createSongRow({
                    id: `song-${index}`,
                    path: `/scenario/music/row-${index}.mp3`,
                    title: `Row ${index}`,
                })
            }),
            offset,
            total,
            metadata: { discGroups: [] },
        }
    }

/**
 * A responder serving `library:query-albums` out of a catalog of `total` albums titled
 * `Album 0`, `Album 1`, … so a test can name the tiles it expects at a scroll position.
 */
export const albumCatalogResponder =
    (total: number): ScenarioResponder<QueryAlbumsRequest, AlbumWindowResult> =>
    request => {
        const offset = Math.max(0, Math.min(request.window.offset, total))
        const count = Math.max(0, Math.min(request.window.limit, total - offset))
        return {
            rows: Array.from({ length: count }, (_row, position) => {
                const index = offset + position
                return createAlbumRow({ id: `album-${index}`, title: `Album ${index}` })
            }),
            offset,
            total,
        }
    }

export const createRendererScenario = async (
    page: Page,
    scenario: RendererScenario,
    path = '/feed',
): Promise<RendererScenarioController> => {
    const initializeScenario = (
        createRuntime: typeof createScenarioRuntime,
        mergePatch: typeof mergeSettingsPatch,
        scenario: string,
        channels: {
            requests: typeof desktopRequests
            debugRequests: typeof desktopDebugRequests
            commands: typeof desktopCommands
            subscriptions: typeof desktopSubscriptions
        },
    ) => {
        type Listener = (payload: unknown) => void
        const {
            serializeScenarioValue,
            parseScenarioValue,
            isScenarioBehavior,
            isRendererScenario,
            nextBehavior,
        } = createRuntime()

        const hydratedScenario = parseScenarioValue(scenario)
        if (!isRendererScenario(hydratedScenario)) throw new Error('Invalid renderer scenario')
        const getSettingsBehavior = hydratedScenario.handlers['get-settings']
        if (getSettingsBehavior?.kind !== 'resolve') {
            throw new Error('Renderer scenarios require a resolving get-settings handler')
        }
        const state: ScenarioState = {
            handlers: hydratedScenario.handlers,
            settings: getSettingsBehavior.value as AppSettings,
            calls: [],
            nextCallId: 1,
            pending: {},
        }
        const listeners = new Map<string, Set<Listener>>()

        const settlePending = (
            channel: string,
            settle: (pendingCall: ScenarioState['pending'][string][number]) => void,
        ) => {
            const pending = state.pending[channel]?.shift()
            if (!pending) throw new Error(`No pending scenario call for ${channel}`)
            settle(pending)
        }

        const invoke = (channel: string, payload?: unknown): Promise<unknown> => {
            const call = { id: state.nextCallId++, channel, payload }
            state.calls.push(call)

            const behavior = nextBehavior(state.handlers, channel)
            if (behavior.kind === 'resolve') {
                return Promise.resolve(behavior.value)
            }
            if (behavior.kind === 'set-settings') {
                state.settings = payload as AppSettings
                return Promise.resolve(state.settings)
            }
            if (behavior.kind === 'patch-settings') {
                state.settings = mergePatch(state.settings, payload as Partial<AppSettings>)
                return Promise.resolve(state.settings)
            }
            if (behavior.kind === 'reject') {
                const error = new Error(behavior.message)
                if (behavior.userFacingMessage) {
                    Object.assign(error, { userFacingMessage: behavior.userFacingMessage })
                }
                return Promise.reject(error)
            }
            if (behavior.kind === 'respond') {
                return window
                    .__maestroRespond(behavior.responder, serializeScenarioValue(payload))
                    .then(parseScenarioValue)
            }

            return new Promise((resolve, reject) => {
                const pendingCall = { callId: call.id, channel, resolve, reject }
                state.pending[channel] = [...(state.pending[channel] ?? []), pendingCall]
            })
        }

        const subscribe = (channel: string, listener: Listener) => {
            const subscribers = listeners.get(channel) ?? new Set<Listener>()
            const handler: Listener = payload => listener(payload)
            listeners.set(channel, subscribers)
            subscribers.add(handler)
            return () => {
                subscribers.delete(handler)
            }
        }

        Object.assign(window, {
            maestro: {
                ...Object.fromEntries(
                    Object.entries(channels.requests).map(([name, channel]) => [
                        name,
                        (payload?: unknown) => invoke(channel, payload),
                    ]),
                ),
                ...Object.fromEntries(
                    Object.entries(channels.commands).map(([name, channel]) => [
                        name,
                        () => {
                            state.calls.push({ id: state.nextCallId++, channel, payload: undefined })
                        },
                    ]),
                ),
                subscriptions: Object.fromEntries(
                    Object.entries(channels.subscriptions).map(([name, channel]) => [
                        name,
                        (listener: Listener) => subscribe(channel, listener),
                    ]),
                ),
                platform: 'darwin',
                getPathForFile: () => null,
                debug: Object.fromEntries(
                    Object.entries(channels.debugRequests).map(([name, channel]) => [
                        name,
                        (payload?: unknown) => invoke(channel, payload),
                    ]),
                ),
            },
        })
        window.__maestroScenario = {
            calls: channel => state.calls.filter(call => !channel || call.channel === channel),
            lastCall: channel => state.calls.filter(call => call.channel === channel).at(-1),
            setHandler: (channel, behavior) => {
                state.handlers[channel] = behavior
            },
            resolvePending: (channel, value) => {
                settlePending(channel, pendingCall => pendingCall.resolve(value))
            },
            rejectPending: (channel, message) => {
                settlePending(channel, pendingCall => pendingCall.reject(new Error(message)))
            },
            resolveAllPending: (channel, value) => {
                const pending = state.pending[channel] ?? []
                if (pending.length === 0) throw new Error(`No pending scenario call for ${channel}`)
                state.pending[channel] = []
                for (const pendingCall of pending) pendingCall.resolve(value)
            },
            emit: (channel, payload) => {
                for (const listener of listeners.get(channel) ?? []) {
                    listener(payload)
                }
            },
            deserialize: parseScenarioValue,
            serialize: serializeScenarioValue,
            isBehavior: isScenarioBehavior,
        }
    }

    // Init scripts cannot capture module imports. Pass the self-contained factory's
    // source alongside the installer so the browser uses the helpers Jest exercises.
    const channels = {
        requests: desktopRequests,
        debugRequests: desktopDebugRequests,
        commands: desktopCommands,
        subscriptions: desktopSubscriptions,
    }
    await page.addInitScript({
        content: `(${initializeScenario.toString()})(${createScenarioRuntime.toString()}, ${mergeSettingsPatch.toString()}, ${JSON.stringify(serializeScenarioValue(scenario))}, ${JSON.stringify(channels)})`,
    })
    await page.addInitScript({
        content: `(${installFixtureCoverArt.toString()})(${coverArtSvg.toString()}, ${JSON.stringify(FIXTURE_COVER_ROOT)})`,
    })

    await page.goto(path, { waitUntil: 'domcontentloaded' })

    return new RendererScenarioController(page)
}
