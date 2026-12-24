import { configurePermissionPolicy } from './permissions'

describe('configurePermissionPolicy', () => {
    it('denies media capture requests and permission checks', () => {
        const setPermissionCheckHandler = jest.fn()
        const setPermissionRequestHandler = jest.fn()

        configurePermissionPolicy({ setPermissionCheckHandler, setPermissionRequestHandler })

        const handler = setPermissionRequestHandler.mock.calls[0][0]
        const respond = jest.fn()

        handler(undefined, 'media', respond, { mediaTypes: ['audio'] })

        expect(respond).toHaveBeenCalledWith(false)
        expect(setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
    })

    it('does not grant unrelated permission requests', () => {
        const setPermissionRequestHandler = jest.fn()

        configurePermissionPolicy({ setPermissionCheckHandler: jest.fn(), setPermissionRequestHandler })

        const handler = setPermissionRequestHandler.mock.calls[0][0]
        const respond = jest.fn()

        handler(undefined, 'notifications', respond, {})

        expect(respond).toHaveBeenCalledWith(false)
    })
})
