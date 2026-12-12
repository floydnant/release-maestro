import { newPrescanFactFixture } from '../../../test/fixtures/prescan-fact.fixture'
import {
    MetadataPrescanUpdate,
    MetadataScanUpdate,
    PrescanFileFact,
    SongMetadata,
} from '@release-maestro/core'
import { fromPartial } from '@total-typescript/shoehorn'
import { eq } from 'drizzle-orm'
import {
    access,
    copyFile,
    link,
    mkdir,
    mkdtemp,
    rename,
    rm,
    writeFile,
    symlink,
    stat,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { firstValueFrom, from, Observable, toArray } from 'rxjs'
import { createMigratedTestDatabase } from '../../../test/fixtures/database.fixture'
import { newSongFixture } from '../../../test/fixtures/song-metadata.fixture'
import { songsTable } from '../../database/drizzle.schema'
import { MetadataBackendService } from '../metadata/metadata.backend.service'
import { LibraryBackendRepository } from './library.backend.repository'
import { LibraryBackendService } from './library.backend.service'

jest.mock('node:fs/promises', () => ({
    ...jest.requireActual('node:fs/promises'),
    stat: jest.fn(jest.requireActual('node:fs/promises').stat),
}))

describe('move reconciliation across scan retries', () => {
    let directory: string
    let database: ReturnType<typeof createMigratedTestDatabase>
    let repository: LibraryBackendRepository
    let original: SongMetadata
    let found: SongMetadata
    const fact = (song: SongMetadata): PrescanFileFact => newPrescanFactFixture(song.path, { size: 8 })
    const rows = () => database.db.select().from(songsTable).all()
    const scanner = (
        outcome:
            | 'clean'
            | 'read error'
            | 'discovery error'
            | 'cancelled'
            | 'fatal'
            | 'cancel discovery'
            | 'read fails first',
        abort = new AbortController(),
        modifiedAt = 1_000,
        alsoSeen: SongMetadata[] = [],
        failedFact?: PrescanFileFact,
        unavailableFolders: string[] = [],
    ) =>
        new LibraryBackendService(
            repository,
            fromPartial<MetadataBackendService>({
                ping: async () => ({
                    protocolVersion: 1,
                    engineVersion: '0.1.0',
                    extractorVersion: 'test-extractor',
                }),
                prescan: () => {
                    if (outcome === 'cancel discovery') abort.abort()
                    return from<MetadataPrescanUpdate[]>([
                        {
                            phase: 'batch',
                            items: [
                                { ...fact(found), modifiedAt },
                                ...alsoSeen.map(fact),
                                ...(failedFact ? [failedFact] : []),
                            ],
                        },
                        ...(outcome === 'discovery error'
                            ? [{ phase: 'itemError' as const, path: '/locked', error: 'EACCES' }]
                            : []),
                        { phase: 'completed', count: 1, errors: outcome === 'discovery error' ? 1 : 0 },
                    ])
                },
                readFiles: () =>
                    new Observable<MetadataScanUpdate>(subscriber => {
                        if (outcome === 'read fails first') {
                            subscriber.next({ phase: 'itemError', path: found.path, error: 'read failed' })
                            subscriber.complete()
                            return
                        }
                        subscriber.next({ phase: 'item', metadata: found })
                        if (outcome === 'read error')
                            subscriber.next({
                                phase: 'itemError',
                                path: failedFact?.path ?? '/broken',
                                error: 'read failed',
                            })
                        if (outcome === 'cancelled') abort.abort()
                        if (outcome === 'fatal') subscriber.error(new Error('sidecar disconnected'))
                        else subscriber.complete()
                    }),
            }),
        )
            .scan([dirname(found.path)], abort.signal, false, unavailableFolders)
            .pipe(toArray())

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'maestro-move-retry-'))
        database = createMigratedTestDatabase()
        repository = new LibraryBackendRepository(database.client)
        original = newSongFixture({ path: join(directory, 'original.mp3'), artist: 'Artist', duration: 120 })
        found = { ...original, path: join(directory, 'found.mp3'), fileName: 'found.mp3' }
        await writeFile(original.path, 'original')
        await copyFile(original.path, found.path)
        repository.processPrescanBatch([fact(original)], new Date(10_000), true)
        repository.ingestMetadata(original, fact(original), new Date(10_000), 'test-extractor')
    })
    afterEach(async () => {
        jest.mocked(stat).mockReset().mockImplementation(jest.requireActual('node:fs/promises').stat)
        database.sqlite.close()
        await rm(directory, { recursive: true, force: true })
    })

    it('does not merge an original path that is a dangling symlink', async () => {
        const identity = rows()[0]
        await rm(original.path)
        await symlink(join(directory, 'absent-target'), original.path)
        await firstValueFrom(scanner('clean'))
        expect(rows()).toHaveLength(2)
        expect(rows().find(song => song.path == original.path)?.id).toBe(identity?.id)
    })

    it('keeps a backup separate when an excluded nested symlink loses its renamed target directory', async () => {
        const source = join(directory, 'source')
        const target = join(directory, 'target')
        const renamedTarget = join(directory, 'renamed-target')
        const backup = join(directory, 'backup')
        await mkdir(source)
        await mkdir(join(target, 'Album'), { recursive: true })
        await mkdir(backup)
        await rename(original.path, join(target, 'Album', 'song.mp3'))
        await symlink(target, join(source, 'artist'), 'junction')
        original = { ...original, path: join(source, 'artist', 'Album', 'song.mp3'), fileName: 'song.mp3' }
        database.db.delete(songsTable).run()
        repository.processPrescanBatch([fact(original)], new Date(10_000), true)
        repository.ingestMetadata(original, fact(original), new Date(10_000), 'test-extractor')
        const identity = rows()[0]!
        const backupPath = join(backup, 'song.mp3')
        await rename(found.path, backupPath)
        found = { ...found, path: backupPath, fileName: 'song.mp3' }

        await rename(target, renamedTarget)
        // Only the backup folder remains configured. The original bytes still exist.
        await firstValueFrom(scanner('clean'))
        await expect(access(join(renamedTarget, 'Album', 'song.mp3'))).resolves.toBeUndefined()
        expect(rows()).toHaveLength(2)
        expect(rows().find(song => song.id == identity.id)).toMatchObject({
            path: original.path,
            present: false,
        })
        expect(rows().find(song => song.path == found.path)?.id).not.toBe(identity.id)
        expect(rows().every(song => song.moveOriginId == null)).toBe(true)
    })

    it.each(['folder rename', 'file case', 'folder case', 'hardlink', 'symlink', 'case alias with copy'])(
        'preserves directory-entry evidence during reconciliation: %s',
        async kind => {
            const oldFolder = join(directory, 'Album')
            await mkdir(oldFolder)
            const oldPath = join(oldFolder, 'Song.mp3')
            await rename(original.path, oldPath)
            original = { ...original, path: oldPath }
            database.db.update(songsTable).set({ path: oldPath }).run()
            const identity = rows()[0]!
            let foundPath = join(oldFolder, 'song.mp3')
            if (kind == 'file case') await rename(oldPath, foundPath)
            else if (kind == 'folder case' || kind == 'folder rename') {
                const newFolder = join(directory, kind == 'folder case' ? 'album' : 'Renamed')
                await rename(oldFolder, newFolder)
                foundPath = join(newFolder, 'Song.mp3')
            } else {
                foundPath = join(oldFolder, 'copy.mp3')
                if (kind == 'hardlink') await link(oldPath, foundPath)
                else await symlink(oldPath, foundPath)
                if (kind == 'case alias with copy') {
                    const alias = join(directory, 'ALBUM')
                    await access(alias).catch(() => symlink(oldFolder, alias, 'junction'))
                    original = { ...original, path: join(alias, 'Song.mp3') }
                    database.db.update(songsTable).set({ path: original.path }).run()
                }
            }
            found = { ...found, path: foundPath, fileName: basename(foundPath) }
            const updates = await firstValueFrom(scanner('clean'))
            const moved = kind == 'folder rename' || kind == 'file case' || kind == 'folder case'
            expect(rows()).toHaveLength(moved ? 1 : 2)
            expect(rows().find(song => song.id == identity.id)?.path).toBe(moved ? found.path : original.path)
            expect(updates.at(-1)).toMatchObject({ new: moved ? 0 : 1, changed: moved ? 1 : 0 })
        },
    )

    it('preserves a case-only rename of the same symlink entry', async () => {
        const identity = rows()[0]!
        const target = join(directory, 'target.mp3')
        await rename(original.path, target)
        await symlink(target, original.path)
        const renamed = join(directory, 'ORIGINAL.mp3')
        await rename(original.path, renamed)
        found = { ...original, path: renamed, fileName: 'ORIGINAL.mp3' }
        await firstValueFrom(scanner('clean'))
        expect(rows()).toEqual([
            expect.objectContaining({ id: identity.id, addedAt: identity.addedAt, path: renamed }),
        ])
    })

    it.each(['absent', 'empty mount directory'] as const)(
        'does not absorb a backup from an excluded source volume that is %s',
        async state => {
            const identity = rows()[0]!
            await rm(original.path)
            const volume = process.platform == 'win32' ? 'Z:\\' : '/Volumes/maestro-offline-volume'
            const offlinePath = join(volume, 'excluded', 'original.mp3')
            database.db
                .update(songsTable)
                .set({ path: offlinePath })
                .where(eq(songsTable.id, identity.id))
                .run()
            const actualStat = jest.requireActual('node:fs/promises').stat
            jest.mocked(stat).mockImplementation(path => {
                if (String(path) == volume || String(path) == parse(volume).dir) {
                    if (state == 'absent' || process.platform == 'win32') {
                        return Promise.reject(Object.assign(new Error('offline'), { code: 'ENOENT' }))
                    }
                    return Promise.resolve(fromPartial({ dev: 1, isDirectory: () => true }))
                }
                return actualStat(path)
            })
            await firstValueFrom(scanner('clean'))
            expect(rows()).toHaveLength(2)
            expect(rows().find(song => song.id == identity.id)?.path).toBe(offlinePath)
            expect(jest.mocked(stat)).toHaveBeenCalledWith(volume)
        },
    )

    const unixVolumeTest = process.platform == 'win32' ? it.skip : it
    unixVolumeTest.each(['/media/USB', '/media/user/USB'])(
        'reconciles a move from a mounted source volume at %s',
        async volume => {
            const identity = rows()[0]!
            await rm(original.path)
            database.db
                .update(songsTable)
                .set({ path: join(volume, 'Music', 'original.mp3') })
                .where(eq(songsTable.id, identity.id))
                .run()
            const actualStat = jest.requireActual('node:fs/promises').stat
            jest.mocked(stat).mockImplementation(path => {
                const name = String(path)
                if (name == volume) return Promise.resolve(fromPartial({ dev: 2, isDirectory: () => true }))
                if (name == '/media' || name == '/media/user') {
                    return Promise.resolve(fromPartial({ dev: 1, isDirectory: () => true }))
                }
                return actualStat(path)
            })
            await firstValueFrom(scanner('clean'))
            expect(rows()).toEqual([
                expect.objectContaining({ id: identity.id, addedAt: identity.addedAt, path: found.path }),
            ])
        },
    )

    it('does not absorb a backup while the configured original folder is unavailable', async () => {
        const identity = rows()[0]
        if (!identity) throw new Error('Expected original song')
        await rm(original.path)
        const offline = join(directory, 'offline')
        database.db
            .update(songsTable)
            .set({ path: join(offline, 'original.mp3') })
            .where(eq(songsTable.id, identity.id))
            .run()
        await firstValueFrom(scanner('clean', new AbortController(), 1_000, [], undefined, [offline]))
        expect(rows()).toHaveLength(2)
        expect(rows().find(song => song.id == identity.id)?.path).toBe(join(offline, 'original.mp3'))
    })

    it.each([
        'different size',
        'known different hash',
        'same size unknown',
        'same size same hash',
        'changed known hash',
    ] as const)('reconciles only when failed read evidence cannot hide a copy: %s', async evidence => {
        const identity = rows()[0]
        if (!identity) throw new Error('Expected original song')
        await rm(original.path)
        const broken = {
            ...original,
            path: join(directory, 'broken.mp3'),
            fileName: 'broken.mp3',
            contentHash: evidence == 'same size same hash' ? original.contentHash : 'b'.repeat(64),
        }
        const brokenFact = { ...fact(broken), size: evidence == 'different size' ? 9 : 8 }
        if (evidence != 'different size' && evidence != 'same size unknown') {
            repository.processPrescanBatch([brokenFact], new Date(10_001))
            repository.ingestMetadata(broken, brokenFact, new Date(10_001), 'older-extractor')
        }
        if (evidence == 'changed known hash') brokenFact.modifiedAt += 1
        await firstValueFrom(scanner('read error', new AbortController(), 1_000, [], brokenFact))
        const canMerge = evidence == 'different size' || evidence == 'known different hash'
        expect(rows()).toHaveLength(canMerge ? 2 : 3)
        expect(rows().find(song => song.id == identity.id)?.path).toBe(canMerge ? found.path : original.path)
        expect(rows().find(song => song.id == identity.id)?.addedAt).toEqual(identity.addedAt)
    })

    it.each([
        'read error',
        'discovery error',
        'cancelled',
        'fatal',
        'cancel discovery',
        'read fails first',
    ] as const)('retains proof of an excluded original despite %s', async outcome => {
        const result = firstValueFrom(scanner(outcome))
        if (outcome === 'fatal') await expect(result).rejects.toThrow('sidecar disconnected')
        else await result
        const copies = rows()
        expect(copies).toHaveLength(2)
        await rm(original.path)
        await firstValueFrom(scanner('clean'))
        expect(
            rows()
                .map(song => song.id)
                .sort(),
        ).toEqual(copies.map(song => song.id).sort())
        expect(rows().filter(song => song.present)).toHaveLength(1)
    })

    it.each([1_000, 2_000])('reports a repaired retry as changed, current mtime %s', async modifiedAt => {
        const identity = rows()[0]
        if (!identity) throw new Error('Expected original song')
        await rm(original.path)
        await firstValueFrom(scanner('read error'))
        expect(rows()).toHaveLength(2)
        const updates = await firstValueFrom(scanner('clean', new AbortController(), modifiedAt))
        expect(updates.at(-1)).toMatchObject({ phase: 'completed', new: 0, changed: 1, unchanged: 0 })
        expect(rows()).toEqual([
            expect.objectContaining({ id: identity.id, addedAt: identity.addedAt, path: found.path }),
        ])
    })

    it('does not infer a move from an unchecked source after cancellation', async () => {
        await rm(original.path)
        await firstValueFrom(scanner('cancelled'))
        expect(rows().every(song => song.moveOriginId == null)).toBe(true)
        await firstValueFrom(scanner('clean'))
        expect(rows()).toHaveLength(2)
    })

    it.each(['discovery error', 'fatal'] as const)(
        'retains pending move evidence without applying identities after %s',
        async outcome => {
            const identity = rows()[0]!
            await rm(original.path)
            const result = firstValueFrom(scanner(outcome))
            if (outcome == 'fatal') await expect(result).rejects.toThrow('sidecar disconnected')
            else await result
            expect(rows()).toHaveLength(2)
            expect(rows().find(song => song.id == identity.id)).toMatchObject({
                path: original.path,
                present: true,
            })
            expect(rows().find(song => song.path == found.path)?.moveOriginId).toBe(identity.id)
            await firstValueFrom(scanner('clean'))
            expect(rows()).toEqual([
                expect.objectContaining({ id: identity.id, path: found.path, moveOriginId: null }),
            ])
        },
    )

    it.each(['original', 'third'])(
        'preserves the original identity after a failed rename followed by a move to %s',
        async destination => {
            const identity = rows()[0]
            if (!identity) throw new Error('Expected original song')
            await rm(original.path)
            await firstValueFrom(scanner('read error'))
            expect(rows()).toHaveLength(2)
            const path = destination == 'original' ? original.path : join(directory, 'third.mp3')
            await rename(found.path, path)
            found = { ...found, path, fileName: basename(path) }
            const updates = await firstValueFrom(scanner('clean'))
            expect(updates.at(-1)).toMatchObject({ phase: 'completed', new: 0, changed: 1, unchanged: 0 })
            expect(rows()).toEqual([
                expect.objectContaining({ id: identity.id, addedAt: identity.addedAt, path }),
            ])
            await firstValueFrom(scanner('clean'))
            expect(rows()).toHaveLength(1)
            expect(rows()[0]?.id).toBe(identity.id)
        },
    )

    it('forgets a pending rename if both paths subsequently coexist outside the scan', async () => {
        await rm(original.path)
        await firstValueFrom(scanner('read error'))
        await copyFile(found.path, original.path)
        await firstValueFrom(scanner('read error'))
        const identities = rows()
            .map(song => song.id)
            .sort()
        await rm(original.path)
        await firstValueFrom(scanner('clean'))
        expect(
            rows()
                .map(song => song.id)
                .sort(),
        ).toEqual(identities)
    })

    it('keeps a returned original and an excluded destination as copies', async () => {
        await rm(original.path)
        await firstValueFrom(scanner('read error'))
        await copyFile(found.path, original.path)
        found = original
        await firstValueFrom(scanner('clean'))
        const identities = rows()
            .map(song => song.id)
            .sort()
        expect(identities).toHaveLength(2)
        await rm(join(directory, 'found.mp3'))
        await firstValueFrom(scanner('clean'))
        expect(
            rows()
                .map(song => song.id)
                .sort(),
        ).toEqual(identities)
    })

    it('retains the first identity across repeated failed renames and a new service instance', async () => {
        const identity = rows()[0]
        if (!identity) throw new Error('Expected original song')
        await rm(original.path)
        await firstValueFrom(scanner('read error'))
        for (const name of ['third.mp3', 'fourth.mp3']) {
            const path = join(directory, name)
            await rename(found.path, path)
            found = { ...found, path, fileName: name }
            await firstValueFrom(scanner('read error'))
        }
        expect(rows()).toHaveLength(4)
        repository = new LibraryBackendRepository(database.client)
        await firstValueFrom(scanner('clean'))
        expect(rows()).toEqual([
            expect.objectContaining({ id: identity.id, addedAt: identity.addedAt, path: found.path }),
        ])
    })

    it('discards rename evidence when discovery sees both paths', async () => {
        await rm(original.path)
        await firstValueFrom(scanner('read error'))
        await copyFile(found.path, original.path)
        await firstValueFrom(scanner('clean', new AbortController(), 1_000, [original]))
        const identities = rows()
            .map(song => song.id)
            .sort()
        expect(identities).toHaveLength(2)
        await rm(original.path)
        await firstValueFrom(scanner('clean'))
        expect(
            rows()
                .map(song => song.id)
                .sort(),
        ).toEqual(identities)
    })
})
