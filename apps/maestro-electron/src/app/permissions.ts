import type { Session } from 'electron'

type PermissionSession = Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>

/** The renderer needs playback only. Deny device capture and other browser permissions. */
export function configurePermissionPolicy(session: PermissionSession): void {
    session.setPermissionCheckHandler(() => false)
    session.setPermissionRequestHandler((_webContents, _permission, respond) => {
        respond(false)
    })
}
