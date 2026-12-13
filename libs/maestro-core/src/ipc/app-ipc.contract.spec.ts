import { MAX_FEED_PAGE_SIZE } from '../schemas/feed.schema'
import { ipcOperations } from './app-ipc.contract'
import { desktopCommands, desktopDebugRequests, desktopRequests, desktopSubscriptions } from './desktop-api'

it('allows a full feed page and rejects larger requests at any offset', () => {
    const schema = ipcOperations.loadFeed.input
    const index = 100
    expect(schema.safeParse({ index, count: MAX_FEED_PAGE_SIZE }).success).toBe(true)
    expect(schema.safeParse({ index, count: MAX_FEED_PAGE_SIZE + 1 }).success).toBe(false)
})

it('parses settings patches without filling omitted groups', () => {
    const schema = ipcOperations.patchSettings.input
    expect(schema.parse({ library: { onboardingSkipped: true }, ignored: true })).toEqual({
        library: { onboardingSkipped: true },
    })
    expect(schema.safeParse({ emailPluginConfig: { APPLE_MAIL: { mailboxName: 42 } } }).success).toBe(false)
})

it('validates metadata field types and preserves omitted and cleared fields', () => {
    const schema = ipcOperations.writeMetadata.input
    expect(schema.parse({ path: '/music/song.mp3', update: { artist: null, track: 7 } })).toStrictEqual({
        path: '/music/song.mp3',
        update: { artist: null, track: 7 },
    })
    expect(schema.safeParse({ path: '/music/song.mp3', update: { track: '7' } }).success).toBe(false)
})

it('assigns a unique channel to every desktop operation', () => {
    const channels = Object.values(ipcOperations).map(operation => operation.channel)
    const duplicates = channels.filter((channel, index) => channels.indexOf(channel) !== index)
    expect(duplicates).toEqual([])
})

it.each([
    ['request', false, desktopRequests],
    ['request', true, desktopDebugRequests],
    ['command', false, desktopCommands],
    ['event', false, desktopSubscriptions],
] as const)('binds the %s preload methods with developmentOnly=%s', (kind, developmentOnly, channels) => {
    const expected = Object.entries(ipcOperations).filter(
        ([, operation]) =>
            operation.kind === kind && Object.hasOwn(operation, 'developmentOnly') === developmentOnly,
    )
    expect(channels).toEqual(
        Object.fromEntries(expected.map(([name, operation]) => [name, operation.channel])),
    )
})
