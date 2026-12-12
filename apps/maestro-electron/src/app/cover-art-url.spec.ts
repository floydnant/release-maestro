import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { coverArtUrl, resolveCoverArtPath } from './cover-art-url'

describe('cover art URLs', () => {
    const path = join(tmpdir(), 'Folder Cover #1%.png')

    it('round-trips an issued URL for a local image', () => {
        expect(resolveCoverArtPath(new URL(coverArtUrl(path)).pathname)).toBe(path)
    })

    it('rejects a URL without a signature issued by the main process', () => {
        expect(
            resolveCoverArtPath(`/${Buffer.from(path).toString('base64url')}.${'0'.repeat(64)}`),
        ).toBeNull()
    })
})
