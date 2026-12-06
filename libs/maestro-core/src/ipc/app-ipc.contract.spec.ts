import { mainOperations, rendererOperations } from './app-ipc.contract'
import { desktopCommands, desktopDebugRequests, desktopRequests, desktopSubscriptions } from './desktop-api'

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
