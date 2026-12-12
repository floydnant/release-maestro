import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiContainer } from '../utils/dependency-injection.util'

const mockPaths = { data: '', resources: '' }
jest.mock('../app-env', () => ({ appPaths: mockPaths }))

import { DatabaseClient } from './database.client'

it('releases a database that failed migration before retrying initialization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'maestro-database-'))
    mockPaths.data = directory
    mockPaths.resources = directory // No migrations here.
    const first = new DatabaseClient()
    const useFactory = jest.fn(() => new DatabaseClient()).mockReturnValueOnce(first)
    const container = new DiContainer({ providers: [{ provide: DatabaseClient, useFactory }] })
    const report = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
        await expect(container.get(DatabaseClient)).rejects.toThrow(/journal/i)
        expect(() => first.db).toThrow('Database not initialized')

        mockPaths.resources = join(__dirname, '../../../../..')
        const retry = await container.get(DatabaseClient)
        expect(retry.db).toBeDefined()
        expect(retry).not.toBe(first)
    } finally {
        report.mockRestore()
        await container.destroyAll()
        await rm(directory, { recursive: true, force: true })
    }
})
