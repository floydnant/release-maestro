import { ExternalRefKeys, ExternalRefs, PrescanFileFact, SongMetadata } from '@release-maestro/core'
import { createHash } from 'crypto'
import { NormalizationIssue } from '../../database/drizzle.schema'

const MULTI_VALUE_SEPARATOR = /(?:\s(?:&|feat\.?|ft\.?|vs\.?|x|×)\s|[;/,])/i
const EXTERNAL_REF_KEYS: Record<string, ExternalRefKeys> = {
    ACOUSTID: ExternalRefKeys.AcoustIdId,
    UPC: ExternalRefKeys.Barcode,
    EAN: ExternalRefKeys.Barcode,
    EANUPN: ExternalRefKeys.Barcode,
    UPN: ExternalRefKeys.Barcode,
}
for (const [key, value] of Object.entries(ExternalRefKeys)) {
    EXTERNAL_REF_KEYS[key.toUpperCase()] = value
}

/**
 * The revision of this module's derivation rules.
 *
 * A scan re-reads a file only when the file itself changed — path, size or mtime. That
 * is right for tag edits and wrong for *our* edits: change how a column is derived and
 * every existing row keeps the value the old rules produced, with nothing on disk to
 * trigger a re-read. `yearFromMetadata` was the first case of it, and left the browse
 * table's Year column empty on every library scanned before it existed.
 *
 * **Bump this whenever a change here alters what is written to a song row.** Rows
 * stamped with an older version are re-read on the next scan; that is the only thing
 * that makes a normaliser change reach data already in the database.
 */
export const NORMALIZER_VERSION = 5

export const normalizeDisplayText = (value: string | null | undefined): string | null => {
    const normalized = value?.trim().replace(/\s+/g, ' ')
    return normalized ? normalized : null
}

/**
 * The year a song was issued, read out of the tag and falling back to the leading
 * year of its date. Both a song and its album take their year from this.
 *
 * Almost no MP3 in the wild fills the dedicated year field: `lofty` upgrades ID3v2.3's
 * `TYER` to v2.4's `TDRC` on read, and `TDRC` is a *date*, so `metadata.year` is null
 * for both tag versions and the year arrives only inside `date`. Without this the
 * `songs.year` column — and the browse table's sortable Year column with it — would be
 * empty for essentially every real library.
 *
 * Only a leading four-digit year is accepted, so a malformed date yields null rather
 * than a plausible-looking wrong number.
 */
export const yearFromMetadata = (metadata: Pick<SongMetadata, 'year' | 'date'>): number | null => {
    if (metadata.year != null) return metadata.year

    const match = /^(\d{4})(?:\D|$)/.exec(normalizeDisplayText(metadata.date) ?? '')
    if (!match?.[1]) return null

    const year = Number.parseInt(match[1], 10)
    return Number.isFinite(year) ? year : null
}

const stableValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stableValue)
    if (value && typeof value == 'object') {
        return Object.fromEntries(
            Object.entries(value)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, child]) => [key, stableValue(child)]),
        )
    }
    return value
}

export const stableHash = (value: unknown): string =>
    createHash('sha256')
        .update(JSON.stringify(stableValue(value)))
        .digest('hex')

export const fileFingerprint = (fact: PrescanFileFact): string =>
    stableHash({
        modifiedAt: fact.modifiedAt,
        path: fact.path,
        size: fact.size,
    })

/**
 * Deliberately hashes the *raw* year, and must keep doing so.
 *
 * This key is stored under a unique index and is how an album is found again on the
 * next scan. Changing what goes into it moves songs between album identities and
 * invalidates links to albums left empty by those moves. Swapping in the derived year would
 * also gain nothing: `date` is already part of the key and the derived year is read
 * out of `date`, so it adds no way to tell two albums apart.
 */
export const albumIdentityKey = (metadata: SongMetadata): string =>
    stableHash({
        albumArtist: normalizeDisplayText(metadata.albumArtist),
        catalogNumber: normalizeDisplayText(metadata.catalogNumber),
        date: normalizeDisplayText(metadata.date),
        label: normalizeDisplayText(metadata.label),
        title: normalizeDisplayText(metadata.albumTitle),
        year: metadata.year,
    })

/**
 * A digest of the tag as it was read, including the resolved artwork location.
 * Move matching uses content hashes or persisted tag fields instead.
 *
 * In particular it is **not** what decides whether a file is re-read. That is the file
 * fingerprint, plus {@link NORMALIZER_VERSION} and the Rust extractor revision for
 * changes on our side. Adding derived values here would not change that. Every
 * derivation in this module is a pure function of fields already hashed below.
 */
export const metadataHash = (metadata: SongMetadata): string =>
    stableHash({
        albumArtist: normalizeDisplayText(metadata.albumArtist),
        albumTitle: normalizeDisplayText(metadata.albumTitle),
        artist: normalizeDisplayText(metadata.artist),
        catalogNumber: normalizeDisplayText(metadata.catalogNumber),
        comment: normalizeDisplayText(metadata.comment),
        coverPath: metadata.coverPath,
        date: normalizeDisplayText(metadata.date),
        duration: metadata.duration,
        fileInfo: metadata.fileInfo,
        genre: normalizeDisplayText(metadata.genre),
        label: normalizeDisplayText(metadata.label),
        lyrics: metadata.lyrics,
        bpm: metadata.bpm,
        musicalKey: normalizeDisplayText(metadata.musicalKey),
        energy: normalizeDisplayText(metadata.energy),
        title: normalizeDisplayText(metadata.title),
        track: metadata.track,
        discNumber: metadata.discNumber,
        discTotal: metadata.discTotal,
        trackTotal: metadata.trackTotal,
        year: metadata.year,
        externalRefs: extractExternalRefs(metadata.extraMetadata, metadata.comment),
    })

const canonicalExtraMetadataKey = (key: string): string =>
    key
        .replace(/^Custom:\s*/i, '')
        .replace(/^----:com\.apple\.iTunes:/, '')
        .replace(/[^a-z0-9]/gi, '')
        .toUpperCase()

export const extractExternalRefs = (
    extraMetadata: SongMetadata['extraMetadata'],
    comment: string | null,
): ExternalRefs => {
    const refs: Record<string, string[]> = {}

    for (const [rawKey, rawValue] of extraMetadata) {
        const key = EXTERNAL_REF_KEYS[canonicalExtraMetadataKey(rawKey)]
        const value = rawValue.trim()
        if (!key || !value) continue
        refs[key] ??= []
        if (!refs[key].includes(value)) refs[key].push(value)
    }
    const commentBandcampUrl = comment?.match(/https?:\/\/[^\s]+bandcamp\.com[^\s]*/i)?.[0]
    if (commentBandcampUrl) {
        refs[ExternalRefKeys.BandcampLabelUrl] ??= []
        if (commentBandcampUrl && !refs[ExternalRefKeys.BandcampLabelUrl].includes(commentBandcampUrl))
            refs[ExternalRefKeys.BandcampLabelUrl].push(commentBandcampUrl)
    }

    return refs
}

export const mergeExternalRefs = (refsList: (ExternalRefs | undefined)[]): ExternalRefs => {
    const merged: Record<string, string[]> = {}
    for (const refs of refsList) {
        if (!refs) continue
        for (const [key, value] of Object.entries(refs)) {
            if (!value) continue
            merged[key] ??= []
            const values = Array.isArray(value) ? value : [value]
            for (const v of values) {
                if (v && !merged[key].includes(v)) merged[key].push(v)
            }
        }
    }
    return merged
}

// Refresh file tags without losing stored-only references, even when both share a key.
export const storedExternalRefs = (refs: ExternalRefs, tags: ExternalRefs): ExternalRefs => {
    const stored: ExternalRefs = {}
    for (const key of Object.values(ExternalRefKeys)) {
        const values = refs[key]?.filter(value => !tags[key]?.includes(value))
        if (values?.length) stored[key] = values
    }
    return stored
}

export const relevantExternalRefsMap = {
    artists: [
        ExternalRefKeys.MusicBrainzArtistId,
        ExternalRefKeys.DiscogsArtistLink,
        ExternalRefKeys.DiscogsArtistId,
        ExternalRefKeys.BeatportArtistUrl,
        ExternalRefKeys.BandcampArtistId,
    ],
    albumArtists: [ExternalRefKeys.MusicBrainzReleaseArtistId, ExternalRefKeys.MusicBrainzAlbumArtistId],
    albums: [
        ExternalRefKeys.MusicBrainzReleaseId,
        ExternalRefKeys.MusicBrainzReleaseGroupId,
        ExternalRefKeys.MusicBrainzAlbumId,
        ExternalRefKeys.DiscogsReleaseId,
        ExternalRefKeys.DiscogsMasterReleaseId,
        ExternalRefKeys.BeatportReleaseId,
        ExternalRefKeys.BandcampReleaseId,
        ExternalRefKeys.Barcode,
        ExternalRefKeys.Asin,
        ExternalRefKeys.SpotifyReleaseId,
        ExternalRefKeys.DeezerReleaseId,
        ExternalRefKeys.TraxsourceReleaseId,
        ExternalRefKeys.BeatsourceReleaseId,
        ExternalRefKeys.ItunesReleaseId,
        ExternalRefKeys.JunodownloadReleaseId,
    ],
    recordLabels: [
        ExternalRefKeys.MusicBrainzLabelId,
        ExternalRefKeys.DiscogsLabelLink,
        ExternalRefKeys.BeatportLabelUrl,
        ExternalRefKeys.BandcampLabelUrl,
        ExternalRefKeys.DiscogsLabelId,
        ExternalRefKeys.BandcampLabelId,
    ],
    // For completeness. Not filtering tracks as they always need to
    // retain the full list of references present in the metadata.
    tracks: Object.values(ExternalRefKeys),
} satisfies Record<string, ExternalRefKeys[]>

export const filterExternalRefs = (refs: ExternalRefs, keys: ExternalRefKeys[]): ExternalRefs => {
    const filtered: ExternalRefs = {}
    for (const key of keys) {
        if (refs[key]) filtered[key] = refs[key]
    }
    return filtered
}

export const detectNormalizationIssues = (metadata: SongMetadata): NormalizationIssue[] => {
    const artist = normalizeDisplayText(metadata.artist)
    const albumArtist = normalizeDisplayText(metadata.albumArtist)
    const albumTitle = normalizeDisplayText(metadata.albumTitle)
    const genre = normalizeDisplayText(metadata.genre)
    const recordLabel = normalizeDisplayText(metadata.label)
    const title = normalizeDisplayText(metadata.title)
    const issues: NormalizationIssue[] = []

    if (!artist) issues.push({ type: 'ARTIST_MISSING', field: 'ARTIST' })
    if (albumTitle && !albumArtist) {
        issues.push({ type: 'ALBUM_ARTIST_MISSING', field: 'ALBUM_ARTIST' })
    }
    if (!albumTitle) issues.push({ type: 'ALBUM_TITLE_MISSING', field: 'ALBUM_TITLE' })
    if (artist && MULTI_VALUE_SEPARATOR.test(artist)) {
        issues.push({ type: 'ARTIST_LOOKS_MULTI_VALUE', field: 'ARTIST', value: artist })
    }
    if (albumArtist && MULTI_VALUE_SEPARATOR.test(albumArtist)) {
        issues.push({ type: 'ALBUM_ARTIST_LOOKS_MULTI_VALUE', field: 'ALBUM_ARTIST', value: albumArtist })
    }
    if (genre && MULTI_VALUE_SEPARATOR.test(genre)) {
        issues.push({ type: 'GENRE_LOOKS_MULTI_VALUE', field: 'GENRE', value: genre })
    }
    if (title?.includes(' - ')) {
        issues.push({
            type: 'TITLE_CONTAINS_ARTIST_SEPARATOR',
            field: 'TITLE',
            value: title,
        })
    }
    if (
        artist &&
        recordLabel &&
        artist.localeCompare(recordLabel, undefined, { sensitivity: 'accent' }) == 0
    ) {
        issues.push({ type: 'ARTIST_EQUALS_LABEL', field: 'ARTIST', value: artist })
    }
    if (!genre) issues.push({ type: 'GENRE_MISSING', field: 'GENRE' })

    return issues
}
