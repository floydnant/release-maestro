import { mainOperations, rendererOperations } from './app-ipc.contract'
import { desktopCommands, desktopDebugRequests, desktopRequests, desktopSubscriptions } from './desktop-api'

it('parses settings patches without filling omitted groups', () => {
    const schema = mainOperations.patchSettings.input
    expect(schema.parse({ library: { onboardingSkipped: true }, ignored: true })).toEqual({
        library: { onboardingSkipped: true },
    })
    expect(schema.safeParse({ emailPluginConfig: { APPLE_MAIL: { mailboxName: 42 } } }).success).toBe(false)
})

it('validates metadata field types and preserves omitted and cleared fields', () => {
    const schema = mainOperations.writeMetadata.input
    expect(schema.parse({ path: '/music/song.mp3', update: { artist: null, track: 7 } })).toStrictEqual({
        path: '/music/song.mp3',
        update: { artist: null, track: 7 },
    })
    expect(schema.safeParse({ path: '/music/song.mp3', update: { track: '7' } }).success).toBe(false)
})

it('assigns a unique channel to every desktop operation', () => {
    const channels = [...Object.values(mainOperations), ...Object.values(rendererOperations)].map(
        operation => operation.channel,
    )
    const duplicates = channels.filter((channel, index) => channels.indexOf(channel) !== index)
    expect(duplicates).toEqual([])
})

it('derives the named preload channels from the desktop operations', () => {
    const channels = {
        ...desktopRequests,
        ...desktopDebugRequests,
        ...desktopCommands,
        ...desktopSubscriptions,
    }
    expect(channels).toEqual(
        Object.fromEntries(
            Object.entries({ ...mainOperations, ...rendererOperations }).map(([name, operation]) => [
                name,
                operation.channel,
            ]),
        ),
    )
    expect(Object.keys(desktopDebugRequests)).toEqual(
        Object.entries(mainOperations)
            .filter(([, operation]) => 'developmentOnly' in operation && operation.developmentOnly)
            .map(([name]) => name),
    )
})
