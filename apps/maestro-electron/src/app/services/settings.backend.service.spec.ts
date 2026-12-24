import { AppSettings } from '@release-maestro/core'
import { fromAny } from '@total-typescript/shoehorn'
import { InMemoryStore } from '../utils/persistent-store.util'
import { SettingsBackendService } from './settings.backend.service'

describe('SettingsBackendService', () => {
    let store: InMemoryStore<AppSettings>
    let service: SettingsBackendService

    beforeEach(() => {
        store = new InMemoryStore<AppSettings>()
        service = new SettingsBackendService(store)
    })

    it('patches preserve unrelated fields', () => {
        service.setSettings({
            library: { folders: ['/music'] },
            emailPluginConfig: { APPLE_MAIL: { mailboxName: 'Releases' } },
        })

        const patched = service.patchSettings({ library: { onboardingSkipped: true } })

        expect(patched.library.folders).toEqual(['/music'])
        expect(patched.emailPluginConfig).toEqual({ APPLE_MAIL: { mailboxName: 'Releases' } })
        expect(patched.library.onboardingSkipped).toBe(true)
        // And the patch is what actually got persisted.
        expect(service.getSettings()).toEqual(patched)
    })

    it.each([{}, { APPLE_MAIL: {} }])(
        'preserves the saved mailbox on an empty importer patch %j',
        emailPluginConfig => {
            service.setSettings({
                library: {},
                emailPluginConfig: { APPLE_MAIL: { mailboxName: 'Releases' } },
            })

            service.patchSettings({ emailPluginConfig })

            expect(service.getSettings().emailPluginConfig.APPLE_MAIL?.mailboxName).toBe('Releases')
        },
    )

    it('clears the importer settings when a patch explicitly supplies undefined', () => {
        service.setSettings({ library: {}, emailPluginConfig: { APPLE_MAIL: { mailboxName: 'Releases' } } })

        const patched = service.patchSettings({ emailPluginConfig: undefined })

        expect(patched.emailPluginConfig).toEqual({})
        expect(service.getSettings().emailPluginConfig).toEqual({})
    })

    it('patches merge into a settings group instead of replacing it', () => {
        service.setSettings({ library: { folders: ['/music'] }, emailPluginConfig: {} })

        // A patch naming only one key of `library` must not drop its siblings.
        const patched = service.patchSettings({ library: { onboardingSkipped: true } })

        expect(patched.library).toEqual({ folders: ['/music'], onboardingSkipped: true })
    })

    it('patches merge onto the latest stored state, not a stale caller copy', () => {
        service.setSettings({ library: { folders: ['/old'] }, emailPluginConfig: {} })
        // Another writer updates the store between a caller's read and its patch.
        service.patchSettings({ library: { folders: ['/new'] } })

        const result = service.patchSettings({ library: { onboardingSkipped: true } })

        expect(result.library.folders).toEqual(['/new'])
        expect(result.library.onboardingSkipped).toBe(true)
    })

    it('rejects invalid payloads without touching the store', () => {
        service.setSettings({ library: { folders: ['/music'] }, emailPluginConfig: {} })

        expect(() => service.patchSettings(fromAny({ library: { folders: 'nope' } }))).toThrow()
        expect(() => service.setSettings(fromAny({ library: { folders: [42] } }))).toThrow()

        expect(service.getSettings().library.folders).toEqual(['/music'])
    })

    it('reads a store with individually corrupted fields without throwing', () => {
        store.store = fromAny({
            library: { folders: 'corrupted', onboardingSkipped: true },
        })

        const settings = service.getSettings()

        expect(settings.library.folders).toBeUndefined()
        expect(settings.library.onboardingSkipped).toBe(true)
    })

    it('reads a store whose whole library group is corrupted without throwing', () => {
        store.store = fromAny({ library: 'corrupted' })

        expect(service.getSettings().library).toEqual({})
    })
})
