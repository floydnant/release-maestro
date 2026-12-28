import { PrescanFileFact, SongMetadata } from '@release-maestro/core'
import { randomUUID } from 'crypto'
import {
    and,
    asc,
    count,
    countDistinct,
    eq,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    max,
    min,
    ne,
    notExists,
    notInArray,
    or,
    sql,
} from 'drizzle-orm'
import { DatabaseClient } from '../../database/database.client'
import { compareSongLocations } from './library-move-location'
import {
    albumArtistsTable,
    albumsTable,
    artistRawNameArtistsTable,
    artistRawNamesTable,
    artistsTable,
    DbSong,
    genreRawNameGenresTable,
    genreRawNamesTable,
    genresTable,
    recordLabelsTable,
    NormalizationIssue,
    normalizationIssuesTable,
    songArtistsTable,
    songGenresTable,
    songsTable,
} from '../../database/drizzle.schema'
import {
    albumIdentityKey,
    detectNormalizationIssues,
    extractExternalRefs,
    fileFingerprint,
    filterExternalRefs,
    mergeExternalRefs,
    metadataHash,
    NORMALIZER_VERSION,
    normalizeDisplayText,
    yearFromMetadata,
    relevantExternalRefsMap,
    stableHash,
    storedExternalRefs,
} from './library-normalization'

/**
 * Change-detection tallies for one prescan batch. The deep-read queue is NOT
 * derived from this — `listSongsNeedingMetadata` (pending metadata in the DB)
 * is the sole source, which also makes interrupted scans resumable.
 */
export interface PrescanBatchComparison {
    unchanged: number
    changed: number
    new: number
    changedPaths: string[]
}

interface AvailabilityProbe {
    songId: string
    originalPath: string
    foundPath: string
    pendingAlias?: string
}

interface MovedSongCandidate {
    original: DbSong
    found: DbSong
    intermediate?: DbSong[]
}

const previousLocations = (candidate: MovedSongCandidate) =>
    [candidate.original, ...(candidate.intermediate ?? [])].filter(song => song.id != candidate.found.id)

export interface ScanReconciliation {
    seenAt: Date
    /** Discovery and metadata reads finished, with no discovery errors. */
    complete: boolean
    changedPaths: ReadonlySet<string>
    /** Null means the worker returned metadata without matching discovery facts. */
    failedReadPaths: ReadonlySet<string | null>
    unavailableFolders: readonly string[]
    abortSignal?: AbortSignal
}

export interface ScanReconciliationResult {
    moves: number
    adjustments: { new: number; changed: number; unchanged: number }
    missing: number
    normalizationIssues: number | null
}

const titleFromFileName = (fileName: string): string => fileName.replace(/\.[^.]+$/, '').trim() || fileName
const NORMALIZATION_ISSUE_DETECTOR_VERSION = 1

/** A rename chain can exceed SQLite's bind limit even when it has only one origin. */
function* songIdBatches(ids: readonly string[]): Generator<string[]> {
    for (let offset = 0; offset < ids.length; offset += 500) yield ids.slice(offset, offset + 500)
}

const issueFingerprint = (issue: NormalizationIssue): string =>
    stableHash({
        field: issue.field,
        type: issue.type,
        value: issue.value ?? null,
    })

export class LibraryBackendRepository {
    constructor(
        private readonly database: Pick<DatabaseClient, 'db'>,
        private readonly compareLocations: typeof compareSongLocations = compareSongLocations,
    ) {}

    /**
     * Own the proof-to-merge sequence. Positive evidence survives an interrupted scan;
     * identity merges and absence marking require a complete, uncancelled scan.
     * ADR 0001 serializes scans, so no other scan writes while filesystem probes await.
     */
    async reconcileScan(scan: ScanReconciliation): Promise<ScanReconciliationResult> {
        const result: ScanReconciliationResult = {
            moves: 0,
            adjustments: { new: 0, changed: 0, unchanged: 0 },
            missing: 0,
            normalizationIssues: null,
        }
        const pending = this.validPendingMoves(scan.seenAt)
        const probes = this.findAvailabilityProbes(scan.seenAt, pending)
        const candidates = scan.abortSignal?.aborted ? [] : this.findMovedSongCandidates(scan.seenAt, pending)
        // A matched destination takes precedence over a same-size availability
        // probe, including every link of a rename chain.
        for (const candidate of candidates) {
            for (const previous of previousLocations(candidate)) {
                probes.set(previous.id, {
                    songId: previous.id,
                    originalPath: previous.path,
                    foundPath: candidate.found.path,
                })
            }
        }
        const moved = new Set<string>()
        const pendingOrigin = new Map<string, string>()
        const liveOrigins = new Set<string>()
        for (const group of pending) {
            for (const song of group) {
                const origin = song.moveOriginId ?? song.id
                pendingOrigin.set(song.id, origin)
                if (song.lastSeenAt.getTime() == scan.seenAt.getTime()) liveOrigins.add(origin)
            }
        }
        for (const probe of probes.values()) {
            if (scan.abortSignal?.aborted) break
            let location = await this.compareLocations(
                probe.originalPath,
                probe.pendingAlias ?? probe.foundPath,
                scan.unavailableFolders,
            )
            // On a case-sensitive disk the other spelling can be absent.
            // Recheck against the actual discovery before giving up on evidence.
            if (location == 'unknown' && probe.pendingAlias) {
                if (scan.abortSignal?.aborted) break
                location = await this.compareLocations(
                    probe.originalPath,
                    probe.foundPath,
                    scan.unavailableFolders,
                )
            }
            if (location == 'copy') {
                // Commit positive evidence before another filesystem await. Even
                // a forced shutdown during the next probe must preserve this copy.
                const origin = pendingOrigin.get(probe.songId)
                this.database.db.transaction(tx => {
                    tx.update(songsTable)
                        .set({ lastAvailableAt: scan.seenAt })
                        .where(eq(songsTable.id, probe.songId))
                        .run()
                    if (origin && liveOrigins.has(origin)) {
                        tx.update(songsTable)
                            .set({ moveOriginId: null })
                            .where(eq(songsTable.moveOriginId, origin))
                            .run()
                    }
                })
                if (origin) liveOrigins.add(origin)
            }
            if (location == 'moved') moved.add(probe.songId)
            probes.delete(probe.songId)
        }
        // A later absence cannot prove that unchecked originals and copies
        // did not coexist during this scan. Retain the uncertainty on retry.
        if (probes.size) {
            this.database.db.transaction(tx => {
                for (const ids of songIdBatches([...probes.keys()])) {
                    tx.update(songsTable)
                        .set({ lastUnverifiedAt: scan.seenAt })
                        .where(inArray(songsTable.id, ids))
                        .run()
                    // Unrelated same-size files also trigger probes. Only break
                    // a pending link if another path in the chain was available.
                    const uncertain = ids.flatMap(id => {
                        const origin = pendingOrigin.get(id)
                        return origin && liveOrigins.has(origin) ? [origin] : []
                    })
                    if (uncertain.length) {
                        tx.update(songsTable)
                            .set({ moveOriginId: null })
                            .where(inArray(songsTable.moveOriginId, uncertain))
                            .run()
                    }
                }
            })
        }
        const provenMoves = candidates.filter(candidate =>
            previousLocations(candidate).every(song => moved.has(song.id)),
        )
        for (const candidate of provenMoves) this.recordPendingMove(candidate)

        // Check after every asynchronous probe has settled. Cancellation during proof
        // collection must leave all identities intact, including earlier proven pairs.
        if (!scan.complete || scan.abortSignal?.aborted) return result
        const failedReads = [...scan.failedReadPaths].map(path =>
            path == null ? null : this.getReadIdentity(path),
        )
        for (const candidate of provenMoves) {
            // A failed read can hide another same-size match, unless its current hash
            // proves different bytes. Legacy matches have no original byte evidence.
            if (
                failedReads.some(
                    identity =>
                        identity == null ||
                        (identity.size == candidate.found.size &&
                            (candidate.original.contentHash == null ||
                                identity.contentHash == null ||
                                identity.contentHash == candidate.found.contentHash)),
                )
            )
                continue
            this.reconcileMovedSong(candidate)
            result.moves++
            result.normalizationIssues = 0
            if (scan.changedPaths.has(candidate.found.path)) continue
            if (candidate.found.firstSeenAt?.getTime() == scan.seenAt.getTime()) {
                result.adjustments.new -= 1
                result.adjustments.changed += 1
            } else {
                result.adjustments.unchanged -= 1
                result.adjustments.changed += 1
            }
        }
        if (result.normalizationIssues != null)
            result.normalizationIssues = this.countOpenIssuesForReadSongs(scan.seenAt)
        result.missing = this.markNotSeenPresent(scan.seenAt)
        return result
    }

    private pendingMoveGroups(): DbSong[][] {
        const pending = this.database.db
            .select()
            .from(songsTable)
            .where(isNotNull(songsTable.moveOriginId))
            .all()
        if (pending.length == 0) return []
        const pendingByOrigin = new Map<string, DbSong[]>()
        for (const song of pending) {
            if (song.moveOriginId == null) continue
            const group = pendingByOrigin.get(song.moveOriginId) ?? []
            group.push(song)
            pendingByOrigin.set(song.moveOriginId, group)
        }
        const origins = this.database.db
            .select()
            .from(songsTable)
            .where(
                inArray(
                    songsTable.id,
                    this.database.db
                        .select({ id: songsTable.moveOriginId })
                        .from(songsTable)
                        .where(isNotNull(songsTable.moveOriginId)),
                ),
            )
            .all()
        return origins.map(origin => [origin, ...(pendingByOrigin.get(origin.id) ?? [])])
    }

    private validPendingMoves(seenAt: Date): DbSong[][] {
        return this.pendingMoveGroups().filter(group => {
            if (group.filter(song => song.lastSeenAt.getTime() == seenAt.getTime()).length > 1) {
                this.database.db.transaction(tx => {
                    for (const ids of songIdBatches(group.map(song => song.id))) {
                        tx.update(songsTable)
                            .set({ moveOriginId: null })
                            .where(inArray(songsTable.id, ids))
                            .run()
                    }
                })
                return false
            }
            return true
        })
    }

    private recordPendingMove({ original, found, intermediate = [] }: MovedSongCandidate): void {
        const ids = [found, ...intermediate].filter(song => song.id != original.id).map(song => song.id)
        this.database.db.transaction(tx => {
            for (const batch of songIdBatches(ids)) {
                tx.update(songsTable)
                    .set({ moveOriginId: original.id })
                    .where(inArray(songsTable.id, batch))
                    .run()
            }
        })
    }

    /** Positive availability evidence must not depend on a destination finishing its metadata read. */
    private findAvailabilityProbes(seenAt: Date, pending: DbSong[][]): Map<string, AvailabilityProbe> {
        const seenSizes = this.database.db
            .select({ size: songsTable.size })
            .from(songsTable)
            .where(eq(songsTable.lastSeenAt, seenAt))
        const seenSongs = this.database.db
            .select({
                path: songsTable.path,
                size: songsTable.size,
                firstSeenAt: songsTable.firstSeenAt,
                replacedAt: songsTable.replacedAt,
                fingerprintSeenAt: songsTable.fingerprintSeenAt,
            })
            .from(songsTable)
            .where(eq(songsTable.lastSeenAt, seenAt))
            .all()
        // Only the latest discovery for each size is needed to tell whether
        // any destination is new enough. Prefer a qualifying case-only alias.
        type Destination = { path: string; firstSeenAt: Date }
        const bySize = new Map<number, Destination>()
        const bySpelling = new Map<string, Destination>()
        for (const song of seenSongs) {
            const { size, path } = song
            // Use the same chronology as ingest, including replacements
            // that a later deep read can reveal despite an unchanged fingerprint.
            const firstSeenAt = song.fingerprintSeenAt ?? song.replacedAt ?? song.firstSeenAt
            if (!firstSeenAt) continue
            const key = size + '/' + path.toLowerCase()
            const latest = bySize.get(size)
            const alias = bySpelling.get(key)
            if (!latest || latest.firstSeenAt < firstSeenAt) bySize.set(size, { path, firstSeenAt })
            if (!alias || alias.firstSeenAt < firstSeenAt) bySpelling.set(key, { path, firstSeenAt })
        }
        const originals = this.database.db
            .select({
                id: songsTable.id,
                path: songsTable.path,
                size: songsTable.size,
                lastAvailableAt: songsTable.lastAvailableAt,
            })
            .from(songsTable)
            .where(and(lt(songsTable.lastSeenAt, seenAt), inArray(songsTable.size, seenSizes)))
            .all()
        const probes = new Map<string, AvailabilityProbe>()
        for (const original of originals) {
            const alias = bySpelling.get(original.size + '/' + original.path.toLowerCase())
            const destination =
                alias && alias.firstSeenAt > original.lastAvailableAt ? alias : bySize.get(original.size)
            if (destination && destination.firstSeenAt > original.lastAvailableAt) {
                probes.set(original.id, {
                    songId: original.id,
                    originalPath: original.path,
                    foundPath: destination.path,
                })
            }
        }
        for (const group of pending) {
            const found = group.find(song => song.lastSeenAt.getTime() == seenAt.getTime())
            if (found) {
                // A return to an earlier path reverses discovery chronology.
                for (const song of group) {
                    if (song.id != found.id)
                        probes.set(song.id, {
                            songId: song.id,
                            originalPath: song.path,
                            foundPath: found.path,
                        })
                }
                continue
            }
            // An unrelated same-size file can trigger checks of both spellings
            // of a case-only rename. Compare those entries against each other.
            const spellings = new Map<string, DbSong>()
            for (const song of group) {
                const key = song.path.toLowerCase()
                const other = spellings.get(key)
                if (!other) {
                    spellings.set(key, song)
                    continue
                }
                const currentProbe = probes.get(song.id)
                const otherProbe = probes.get(other.id)
                if (currentProbe) currentProbe.pendingAlias = other.path
                if (otherProbe) otherProbe.pendingAlias = song.path
            }
        }
        return probes
    }

    /** Match only complete, unambiguous pairs after every discovery/deep-read batch. */
    private findMovedSongCandidates(seenAt: Date, pending: DbSong[][]): MovedSongCandidate[] {
        const pendingSizes = new Map(pending.map(group => [group[0]?.id, group.length]))
        const candidates = new Map<string, MovedSongCandidate>()
        const seenCount = count(sql`case when ${eq(songsTable.lastSeenAt, seenAt)} then 1 end`)
        const contentGroups = this.database.db
            .select({ hash: songsTable.contentHash, size: songsTable.size, total: count(), seen: seenCount })
            .from(songsTable)
            .where(isNotNull(songsTable.contentHash))
            .groupBy(songsTable.contentHash, songsTable.size)
            .having(and(gt(count(), 1), gt(seenCount, 0)))
            .all()
        const consider = (pair: DbSong[], legacy: boolean) => {
            if (
                pair.length < 2 ||
                pair.filter(song => song.lastSeenAt.getTime() == seenAt.getTime()).length != 1
            )
                return
            const found = pair.find(song => song.lastSeenAt.getTime() == seenAt.getTime())
            if (!found) return
            const origins = new Set(pair.map(song => song.moveOriginId ?? song.id))
            let originId: string | undefined
            if (origins.size == 1) {
                originId = found.moveOriginId ?? found.id
            } else if (
                origins.size == 2 &&
                !found.moveOriginId &&
                !pair.some(song => song.moveOriginId == found.id)
            ) {
                originId = [...origins].find(id => id != found.id)
                const firstSeenAt = found.replacedAt ?? found.firstSeenAt
                if (
                    !firstSeenAt ||
                    pair.some(
                        song =>
                            song.id != found.id &&
                            (firstSeenAt <= song.lastAvailableAt ||
                                (song.lastUnverifiedAt != null && firstSeenAt <= song.lastUnverifiedAt)),
                    )
                )
                    return
            } else return
            const original = pair.find(song => song.id == originId)
            if (!original) return
            // A tag revision can split a pending chain across legacy groups.
            // Never merge a subset and leave the other links pointing at it.
            const expected = pendingSizes.get(original.id)
            if (
                expected &&
                pair.filter(song => (song.moveOriginId ?? song.id) == original.id).length != expected
            )
                return
            // A failed read may leave a hash for an older version of this path.
            if (pair.some(song => song.scannedFileFingerprint != song.fileFingerprint)) return
            if (!found.contentHash || !found.present) return
            if (
                legacy &&
                (original.contentHash ||
                    !original.rawTitle?.trim() ||
                    original.rawTitle == original.fileName ||
                    !(original.rawArtist?.trim() || original.rawAlbumTitle?.trim()) ||
                    !original.duration)
            )
                return
            if (!candidates.has(found.id))
                candidates.set(found.id, {
                    original,
                    found,
                    intermediate: pair.filter(song => song.id != original.id && song.id != found.id),
                })
        }
        const contentCounts = new Map<string, number>()
        for (const group of contentGroups) {
            if (!group.hash) continue
            contentCounts.set(group.hash + '/' + group.size, group.total)
            if (group.seen != 1) continue
            consider(
                this.database.db
                    .select()
                    .from(songsTable)
                    .where(and(eq(songsTable.contentHash, group.hash), eq(songsTable.size, group.size)))
                    .all(),
                false,
            )
        }
        // Older original rows have no byte hash. Group their persisted tags and audio properties,
        // excluding artwork paths and user-editable references. Only inspect sizes needing this fallback.
        const destinationSizes = this.database.db
            .select({ size: songsTable.size })
            .from(songsTable)
            .where(and(eq(songsTable.lastSeenAt, seenAt), isNotNull(songsTable.contentHash)))
        const legacySizes = this.database.db
            .select({ size: songsTable.size })
            .from(songsTable)
            .where(
                and(
                    isNull(songsTable.contentHash),
                    lt(songsTable.lastSeenAt, seenAt),
                    inArray(songsTable.size, destinationSizes),
                ),
            )
        const legacyRows = this.database.db
            .select()
            .from(songsTable)
            .where(inArray(songsTable.size, legacySizes))
            .all()
        const preDiscKeys = new Set(
            legacyRows
                .filter(
                    song =>
                        song.contentHash == null &&
                        song.firstSeenAt == null &&
                        song.discNumber == null &&
                        song.discTotal == null &&
                        song.trackTotal == null,
                )
                .map(song => legacyMoveKey(song, false)),
        )
        const legacyGroups = new Map<string, DbSong[]>()
        for (const song of legacyRows) {
            const baseKey = legacyMoveKey(song, false)
            const key = preDiscKeys.has(baseKey) ? baseKey : legacyMoveKey(song)
            const group = legacyGroups.get(key) ?? []
            group.push(song)
            legacyGroups.set(key, group)
        }
        for (const group of legacyGroups.values()) {
            // A hash match is unsafe if an indistinguishable legacy original could
            // also own the destination. A pending chain must agree on every known hash.
            const legacy = group.filter(song => !song.contentHash && song.lastSeenAt < seenAt)
            if (!legacy.length) continue
            const origins = new Set(legacy.map(song => song.moveOriginId ?? song.id))
            for (const song of group) {
                const candidate = candidates.get(song.id)
                if (candidate && (origins.size != 1 || !origins.has(candidate.original.id))) {
                    candidates.delete(song.id)
                }
            }
            // An earlier extractor may have produced different tags for identical
            // bytes. A smaller tag group cannot disambiguate those copies.
            const hashed = group.filter(song => song.contentHash)
            const first = hashed[0]
            if (!first || hashed.some(song => song.contentHash != first.contentHash)) continue
            if ((contentCounts.get(first.contentHash + '/' + first.size) ?? 1) > hashed.length) continue
            consider(group, true)
        }
        return [...candidates.values()]
    }

    /** Keep the original identity and user state, replace its location and latest derived data atomically. */
    private reconcileMovedSong({ original, found, intermediate = [] }: MovedSongCandidate): void {
        this.database.db.transaction(tx => {
            const sources = [
                ...new Map([original, ...intermediate, found].map(song => [song.id, song])).values(),
            ]
            const sourceIds = sources.map(song => song.id)
            // A replaced path can still carry user state from its former occupant.
            // Leave edits in place alone, but never transfer that state into a move.
            const displaced = new Map(
                sources.flatMap(song =>
                    song.id != original.id && song.replacedAt ? [[song.id, song.replacedAt] as const] : [],
                ),
            )
            const issues = [...songIdBatches(sourceIds)].flatMap(ids =>
                tx
                    .select()
                    .from(normalizationIssuesTable)
                    .where(
                        and(
                            eq(normalizationIssuesTable.entityType, 'SONG'),
                            inArray(normalizationIssuesTable.entityId, ids),
                        ),
                    )
                    .all(),
            )
            const currentIssues = issues.filter(issue => {
                const replacedAt = displaced.get(issue.entityId)
                if (!replacedAt || issue.firstSeenAt >= replacedAt) return true
                if (issue.lastSeenAt < replacedAt) {
                    tx.delete(normalizationIssuesTable).where(eq(normalizationIssuesTable.id, issue.id)).run()
                    return false
                }
                // The detector found the same problem on the new recording.
                issue.firstSeenAt = replacedAt
                if (!issue.closedAt || issue.closedAt < replacedAt) {
                    issue.status = 'OPEN'
                    issue.closedAt = null
                }
                return true
            })
            for (const fingerprint of new Set(currentIssues.map(issue => issue.fingerprint))) {
                const group = currentIssues.filter(issue => issue.fingerprint == fingerprint)
                const originalIssue = group.find(issue => issue.entityId == original.id)
                const current = group.find(issue => issue.entityId == found.id)
                const retained = originalIssue ?? current ?? group[0]
                if (!retained) continue
                const dismissed = group.find(issue => issue.status == 'DISMISSED')
                for (const issue of group.filter(issue => issue.id != retained.id)) {
                    tx.delete(normalizationIssuesTable).where(eq(normalizationIssuesTable.id, issue.id)).run()
                }
                tx.update(normalizationIssuesTable)
                    .set({
                        entityId: original.id,
                        firstSeenAt: retained.firstSeenAt,
                        lastSeenAt: current?.lastSeenAt ?? retained.lastSeenAt,
                        detectorVersion: current?.detectorVersion ?? retained.detectorVersion,
                        status: dismissed
                            ? 'DISMISSED'
                            : (current?.status ??
                              (retained.status == 'OPEN' ? 'DISAPPEARED' : retained.status)),
                        closedAt: dismissed
                            ? dismissed.closedAt
                            : current
                              ? current.closedAt
                              : retained.status == 'OPEN'
                                ? found.lastScannedAt
                                : retained.closedAt,
                    })
                    .where(eq(normalizationIssuesTable.id, retained.id))
                    .run()
            }
            if (found.id != original.id) {
                tx.delete(songArtistsTable).where(eq(songArtistsTable.songId, original.id)).run()
                tx.update(songArtistsTable)
                    .set({ songId: original.id })
                    .where(eq(songArtistsTable.songId, found.id))
                    .run()
                tx.delete(songGenresTable).where(eq(songGenresTable.songId, original.id)).run()
                tx.update(songGenresTable)
                    .set({ songId: original.id })
                    .where(eq(songGenresTable.songId, found.id))
                    .run()
            }
            for (const ids of songIdBatches(sourceIds.filter(id => id != original.id))) {
                tx.delete(songsTable).where(inArray(songsTable.id, ids)).run()
            }
            tx.update(songsTable)
                .set({
                    ...found,
                    id: original.id,
                    addedAt: original.addedAt,
                    firstSeenAt: original.firstSeenAt,
                    replacedAt: original.replacedAt,
                    moveOriginId: null,
                    externalRefs: mergeExternalRefs([
                        found.tagExternalRefs ?? found.externalRefs,
                        ...sources
                            .filter(song => !displaced.has(song.id))
                            .map(song =>
                                song.tagExternalRefs
                                    ? storedExternalRefs(song.externalRefs, song.tagExternalRefs)
                                    : song.externalRefs,
                            ),
                    ]),
                })
                .where(eq(songsTable.id, original.id))
                .run()
            reconcileAlbumMembers(
                tx,
                sources.map(song => song.albumId),
            )
        })
    }

    private countOpenIssuesForReadSongs(seenAt: Date): number {
        return (
            this.database.db
                .select({ value: countDistinct(songsTable.id) })
                .from(songsTable)
                .innerJoin(
                    normalizationIssuesTable,
                    and(
                        eq(normalizationIssuesTable.entityType, 'SONG'),
                        eq(normalizationIssuesTable.entityId, songsTable.id),
                    ),
                )
                .where(
                    and(
                        eq(songsTable.lastSeenAt, seenAt),
                        gte(songsTable.lastScannedAt, seenAt),
                        eq(normalizationIssuesTable.status, 'OPEN'),
                    ),
                )
                .get()?.value ?? 0
        )
    }

    /** Current fingerprint proves whether a stored hash is still evidence about this file. */
    private getReadIdentity(path: string): { size: number; contentHash: string | null } | null {
        const song = this.database.db
            .select({
                size: songsTable.size,
                contentHash: songsTable.contentHash,
                fileFingerprint: songsTable.fileFingerprint,
                scannedFileFingerprint: songsTable.scannedFileFingerprint,
            })
            .from(songsTable)
            .where(eq(songsTable.path, path))
            .get()
        return song
            ? {
                  size: song.size,
                  contentHash: song.fileFingerprint == song.scannedFileFingerprint ? song.contentHash : null,
              }
            : null
    }

    nextScanSeenAt(): Date {
        const latest = this.database.db
            .select({ value: max(songsTable.lastSeenAt) })
            .from(songsTable)
            .get()?.value
        return new Date(Math.max(Date.now(), (latest?.getTime() ?? 0) + 1))
    }

    processPrescanBatch(facts: PrescanFileFact[], seenAt: Date, initialScan = false): PrescanBatchComparison {
        if (facts.length == 0) {
            return { unchanged: 0, changed: 0, new: 0, changedPaths: [] }
        }

        const existingSongs = this.database.db
            .select()
            .from(songsTable)
            .where(
                inArray(
                    songsTable.path,
                    facts.map(fact => fact.path),
                ),
            )
            .all()
        const existingByPath = new Map<string, DbSong>()
        for (const song of existingSongs) {
            existingByPath.set(song.path, song)
        }
        const comparison: PrescanBatchComparison = {
            unchanged: 0,
            changed: 0,
            new: 0,
            changedPaths: [],
        }

        this.database.db.transaction(tx => {
            for (const fact of facts) {
                const fingerprint = fileFingerprint(fact)
                const existing = existingByPath.get(fact.path)
                const fileValues = {
                    fileName: fact.fileName,
                    size: fact.size,
                    modifiedAt: new Date(fact.modifiedAt),
                    createdAt: fact.createdAt ? new Date(fact.createdAt) : null,
                    fileFingerprint: fingerprint,
                    // A forced read can reveal new bytes even at the same size
                    // and mtime. Keep the first observation since the last read.
                    fingerprintSeenAt:
                        existing?.fileFingerprint == fingerprint
                            ? (existing.fingerprintSeenAt ?? seenAt)
                            : seenAt,
                    present: true,
                    lastSeenAt: seenAt,
                    lastAvailableAt: seenAt,
                }

                if (!existing) {
                    tx.insert(songsTable)
                        .values({
                            id: randomUUID(),
                            path: fact.path,
                            ...fileValues,
                            firstSeenAt: seenAt,
                            addedAt: initialScan ? (fileValues.createdAt ?? seenAt) : seenAt,
                            title: titleFromFileName(fact.fileName),
                        })
                        .run()
                    comparison.new += 1
                    continue
                }

                tx.update(songsTable).set(fileValues).where(eq(songsTable.id, existing.id)).run()

                if (existing.fileFingerprint == fingerprint) {
                    comparison.unchanged += 1
                } else {
                    comparison.changed += 1
                    comparison.changedPaths.push(fact.path)
                }
            }
            // Persist observed coexistence in this batch's transaction. Otherwise a
            // restart before reconciliation can overwrite the only proof of a copy.
            const touched = [...new Set(existingSongs.map(song => song.moveOriginId ?? song.id))]
            for (const ids of songIdBatches(touched)) {
                const seenOrigins = tx
                    .select({ id: songsTable.id })
                    .from(songsTable)
                    .where(and(inArray(songsTable.id, ids), eq(songsTable.lastSeenAt, seenAt)))
                const coexisting = tx
                    .select({ id: songsTable.moveOriginId })
                    .from(songsTable)
                    .where(and(inArray(songsTable.moveOriginId, ids), eq(songsTable.lastSeenAt, seenAt)))
                    .groupBy(songsTable.moveOriginId)
                    .having(or(gt(count(), 1), inArray(songsTable.moveOriginId, seenOrigins)))
                tx.update(songsTable)
                    .set({ moveOriginId: null })
                    .where(inArray(songsTable.moveOriginId, coexisting))
                    .run()
            }
        })

        return comparison
    }

    markNotSeenPresent(scanStartedAt: Date): number {
        return this.database.db
            .update(songsTable)
            .set({ present: false })
            .where(and(eq(songsTable.present, true), lt(songsTable.lastSeenAt, scanStartedAt)))
            .run().changes
    }

    /** Use the song path index to check covers without repeatedly sorting the whole library. */
    listSeenSongCovers(seenAt: Date, afterPath: string | null, limit: number) {
        return this.database.db
            .select({ path: songsTable.path, coverPath: songsTable.coverPath })
            .from(songsTable)
            .where(
                and(
                    eq(songsTable.lastSeenAt, seenAt),
                    isNotNull(songsTable.coverPath),
                    afterPath === null ? undefined : gt(songsTable.path, afterPath),
                ),
            )
            .orderBy(asc(songsTable.path))
            .limit(limit)
            .all()
            .flatMap(song =>
                song.coverPath === null ? [] : [{ path: song.path, coverPath: song.coverPath }],
            )
    }

    queueSongsWithMissingCovers(seenAt: Date, songPaths: string[]): void {
        if (songPaths.length === 0) return
        // Artwork retries must not invalidate the fingerprint that proves the audio hash.
        this.database.db
            .update(songsTable)
            .set({ coverNeedsRefresh: true })
            .where(and(eq(songsTable.lastSeenAt, seenAt), inArray(songsTable.path, songPaths)))
            .run()
    }

    listSongsNeedingMetadata(
        seenAt: Date,
        afterPath: string | null,
        limit: number,
        extractorVersion: string,
    ): (PrescanFileFact & { artworkOnly?: boolean })[] {
        const pendingCondition = and(
            eq(songsTable.lastSeenAt, seenAt),
            songsNeedingMetadata(extractorVersion),
        )
        const where = afterPath
            ? and(
                  eq(songsTable.lastSeenAt, seenAt),
                  eq(songsTable.present, true),
                  pendingCondition,
                  gt(songsTable.path, afterPath),
              )
            : and(eq(songsTable.lastSeenAt, seenAt), eq(songsTable.present, true), pendingCondition)

        return this.database.db
            .select({
                path: songsTable.path,
                fileName: songsTable.fileName,
                size: songsTable.size,
                modifiedAt: songsTable.modifiedAt,
                createdAt: songsTable.createdAt,
                artworkOnly: sql<number>`case when ${needsAudioRead(extractorVersion)} then 0 else 1 end`,
            })
            .from(songsTable)
            .where(where)
            .orderBy(asc(songsTable.path))
            .limit(limit)
            .all()
            .map(song => ({
                path: song.path,
                fileName: song.fileName,
                size: song.size,
                modifiedAt: song.modifiedAt.getTime(),
                ...(song.artworkOnly ? { artworkOnly: true } : {}),
                ...(song.createdAt ? { createdAt: song.createdAt.getTime() } : {}),
            }))
    }

    countSongsNeedingMetadata(seenAt: Date, extractorVersion: string): number {
        return (
            this.database.db
                .select({ count: count(songsTable.id) })
                .from(songsTable)
                .where(
                    and(
                        eq(songsTable.present, true),
                        eq(songsTable.lastSeenAt, seenAt),
                        songsNeedingMetadata(extractorVersion),
                    ),
                )
                .get()?.count ?? 0
        )
    }

    countSongsNeedingVersionRefresh(seenAt: Date, extractorVersion: string): number {
        return (
            this.database.db
                .select({ count: count(songsTable.id) })
                .from(songsTable)
                .where(
                    and(
                        eq(songsTable.present, true),
                        eq(songsTable.lastSeenAt, seenAt),
                        eq(songsTable.scannedFileFingerprint, songsTable.fileFingerprint),
                        metadataRevisionMismatch(extractorVersion),
                    ),
                )
                .get()?.count ?? 0
        )
    }

    /** @returns the number of normalization issues left OPEN on the song after ingest. */
    ingestMetadata(
        metadata: SongMetadata,
        fact: PrescanFileFact,
        scannedAt: Date,
        extractorVersion: string,
    ): number {
        const db = this.database.db
        const rawArtist = metadata.artist
        const rawAlbumArtist = metadata.albumArtist
        const rawGenre = metadata.genre
        const artistText = normalizeDisplayText(rawArtist)
        const albumArtistText = normalizeDisplayText(rawAlbumArtist)
        const albumTitle = normalizeDisplayText(metadata.albumTitle)
        const genreText = normalizeDisplayText(metadata.genre)
        const recordLabelText = normalizeDisplayText(metadata.label)
        // Almost no MP3 fills the dedicated year field — see `yearFromMetadata`.
        const year = yearFromMetadata(metadata)
        const externalRefs = extractExternalRefs(metadata.extraMetadata, metadata.comment)

        return db.transaction(tx => {
            const getOrCreateArtist = (name: string): string => {
                const existing = tx
                    .select({ id: artistsTable.id })
                    .from(artistsTable)
                    .where(eq(artistsTable.name, name))
                    .get()
                if (existing) return existing.id

                const id = randomUUID()
                tx.insert(artistsTable)
                    .values({
                        id,
                        name,
                    })
                    .onConflictDoNothing()
                    .run()
                return (
                    tx
                        .select({ id: artistsTable.id })
                        .from(artistsTable)
                        .where(eq(artistsTable.name, name))
                        .get()?.id ?? id
                )
            }

            const resolveArtists = (rawText: string | null, displayText: string | null): string[] => {
                if (!rawText || !displayText) return []

                const now = scannedAt
                const existingRawName = tx
                    .select()
                    .from(artistRawNamesTable)
                    .where(eq(artistRawNamesTable.rawText, rawText))
                    .get()
                const rawNameId = existingRawName?.id ?? randomUUID()

                if (existingRawName) {
                    tx.update(artistRawNamesTable)
                        .set({ normalizedText: displayText, lastSeenAt: now })
                        .where(eq(artistRawNamesTable.id, rawNameId))
                        .run()
                } else {
                    tx.insert(artistRawNamesTable)
                        .values({
                            id: rawNameId,
                            rawText,
                            normalizedText: displayText,
                            firstSeenAt: now,
                            lastSeenAt: now,
                            createdAt: now,
                            updatedAt: now,
                        })
                        .run()
                }

                if (existingRawName?.confirmedByUser) {
                    const resolvedArtists = tx
                        .select({ artistId: artistRawNameArtistsTable.artistId })
                        .from(artistRawNameArtistsTable)
                        .where(eq(artistRawNameArtistsTable.artistRawNameId, rawNameId))
                        .orderBy(asc(artistRawNameArtistsTable.position))
                        .all()
                        .map(row => row.artistId)
                    if (resolvedArtists.length > 0) return resolvedArtists
                }

                const artistId = getOrCreateArtist(displayText)
                tx.delete(artistRawNameArtistsTable)
                    .where(eq(artistRawNameArtistsTable.artistRawNameId, rawNameId))
                    .run()
                tx.insert(artistRawNameArtistsTable)
                    .values({ artistRawNameId: rawNameId, artistId, position: 0 })
                    .run()
                return [artistId]
            }

            const getOrCreateRecordLabel = (name: string | null): string | null => {
                if (!name) return null
                const existingLabel = tx
                    .select({ id: recordLabelsTable.id, externalRefs: recordLabelsTable.externalRefs })
                    .from(recordLabelsTable)
                    .where(eq(recordLabelsTable.name, name))
                    .get()
                if (existingLabel) {
                    tx.update(recordLabelsTable)
                        .set({
                            externalRefs: mergeExternalRefs([
                                existingLabel.externalRefs,
                                filterExternalRefs(externalRefs, relevantExternalRefsMap.recordLabels),
                            ]),
                        })
                        .where(eq(recordLabelsTable.id, existingLabel.id))
                        .run()

                    return existingLabel.id
                }

                const id = randomUUID()
                tx.insert(recordLabelsTable)
                    .values({
                        id,
                        name,
                        externalRefs: filterExternalRefs(externalRefs, relevantExternalRefsMap.recordLabels),
                    })
                    .onConflictDoNothing()
                    .run()
                return (
                    tx
                        .select({ id: recordLabelsTable.id })
                        .from(recordLabelsTable)
                        .where(eq(recordLabelsTable.name, name))
                        .get()?.id ?? id
                )
            }

            const getOrCreateGenre = (name: string): string => {
                const existingGenre = tx
                    .select({ id: genresTable.id })
                    .from(genresTable)
                    .where(eq(genresTable.name, name))
                    .get()
                if (existingGenre) return existingGenre.id

                const id = randomUUID()
                tx.insert(genresTable).values({ id, name }).onConflictDoNothing().run()
                return (
                    tx
                        .select({ id: genresTable.id })
                        .from(genresTable)
                        .where(eq(genresTable.name, name))
                        .get()?.id ?? id
                )
            }

            const resolveGenres = (rawText: string | null, displayText: string | null): string[] => {
                if (!rawText || !displayText) return []

                const now = scannedAt
                const existingRawName = tx
                    .select()
                    .from(genreRawNamesTable)
                    .where(eq(genreRawNamesTable.rawText, rawText))
                    .get()
                const rawNameId = existingRawName?.id ?? randomUUID()

                if (existingRawName) {
                    tx.update(genreRawNamesTable)
                        .set({ normalizedText: displayText, lastSeenAt: now })
                        .where(eq(genreRawNamesTable.id, rawNameId))
                        .run()
                } else {
                    tx.insert(genreRawNamesTable)
                        .values({
                            id: rawNameId,
                            rawText,
                            normalizedText: displayText,
                            firstSeenAt: now,
                            lastSeenAt: now,
                            createdAt: now,
                            updatedAt: now,
                        })
                        .run()
                }

                if (existingRawName?.confirmedByUser) {
                    const resolvedGenres = tx
                        .select({ genreId: genreRawNameGenresTable.genreId })
                        .from(genreRawNameGenresTable)
                        .where(eq(genreRawNameGenresTable.genreRawNameId, rawNameId))
                        .orderBy(asc(genreRawNameGenresTable.position))
                        .all()
                        .map(row => row.genreId)
                    if (resolvedGenres.length > 0) return resolvedGenres
                }

                const genreId = getOrCreateGenre(displayText)
                tx.delete(genreRawNameGenresTable)
                    .where(eq(genreRawNameGenresTable.genreRawNameId, rawNameId))
                    .run()
                tx.insert(genreRawNameGenresTable)
                    .values({ genreRawNameId: rawNameId, genreId, position: 0 })
                    .run()
                return [genreId]
            }

            const songArtists = resolveArtists(rawArtist, artistText)
            resolveArtists(rawAlbumArtist, albumArtistText)
            const songGenres = resolveGenres(rawGenre, genreText)
            const recordLabelId = getOrCreateRecordLabel(recordLabelText)
            let albumId: string | null = null

            if (albumTitle) {
                const identityKey = albumIdentityKey(metadata)
                const existingAlbum = tx
                    .select({ id: albumsTable.id, externalRefs: albumsTable.externalRefs })
                    .from(albumsTable)
                    .where(eq(albumsTable.identityKey, identityKey))
                    .get()
                albumId = existingAlbum?.id ?? randomUUID()
                const albumValues = {
                    identityKey,
                    title: albumTitle,
                    artistText: albumArtistText,
                    year,
                    date: normalizeDisplayText(metadata.date),
                    catalogNumber: normalizeDisplayText(metadata.catalogNumber),
                    // Cover art is selected from members by the browse read side.
                    externalRefs: mergeExternalRefs([
                        existingAlbum?.externalRefs,
                        filterExternalRefs(externalRefs, relevantExternalRefsMap.albums),
                    ]),
                    recordLabelId,
                    recordLabelText,
                    // `dateAdded` is set below, once the song this album is being
                    // written for is itself in the table for the `MAX` to see.
                } satisfies Omit<typeof albumsTable.$inferInsert, 'id' | 'dateAdded'>

                if (existingAlbum) {
                    tx.update(albumsTable).set(albumValues).where(eq(albumsTable.id, albumId)).run()
                } else {
                    tx.insert(albumsTable)
                        .values({ id: albumId, ...albumValues })
                        .run()
                }
            }

            const existingSong = tx
                .select({
                    id: songsTable.id,
                    lastSeenAt: songsTable.lastSeenAt,
                    fingerprintSeenAt: songsTable.fingerprintSeenAt,
                    albumId: songsTable.albumId,
                    contentHash: songsTable.contentHash,
                    moveOriginId: songsTable.moveOriginId,
                    externalRefs: songsTable.externalRefs,
                    tagExternalRefs: songsTable.tagExternalRefs,
                })
                .from(songsTable)
                .where(eq(songsTable.path, metadata.path))
                .get()
            const songId = existingSong?.id ?? randomUUID()
            // The previous occupant's chronology cannot rule out a move onto this path.
            // A failed read leaves the old hash and pending evidence untouched.
            const replaced =
                existingSong?.contentHash != null && existingSong.contentHash != metadata.contentHash
            if (replaced) {
                tx.update(songsTable)
                    .set({ moveOriginId: null })
                    .where(eq(songsTable.moveOriginId, existingSong.moveOriginId ?? songId))
                    .run()
            }
            const stored = existingSong?.tagExternalRefs
                ? storedExternalRefs(existingSong.externalRefs, existingSong.tagExternalRefs)
                : {}
            const songValues = {
                path: metadata.path,
                fileName: metadata.fileName,
                size: fact.size,
                modifiedAt: new Date(fact.modifiedAt),
                createdAt: fact.createdAt ? new Date(fact.createdAt) : null,
                fileFingerprint: fileFingerprint(fact),
                scannedFileFingerprint: fileFingerprint(fact),
                coverNeedsRefresh: metadata.coverError !== undefined,
                present: true,
                lastSeenAt: existingSong?.lastSeenAt ?? scannedAt,
                lastScannedAt: scannedAt,
                rawTitle: metadata.title,
                rawArtist,
                rawAlbumTitle: metadata.albumTitle,
                rawAlbumArtist,
                rawGenre: metadata.genre,
                rawRecordLabel: metadata.label,
                title: normalizeDisplayText(metadata.title) ?? titleFromFileName(metadata.fileName),
                artistText,
                albumTitle,
                albumArtistText,
                genreText,
                recordLabelText,
                catalogNumber: normalizeDisplayText(metadata.catalogNumber),
                year,
                trackNumber: metadata.track,
                discNumber: metadata.discNumber,
                discTotal: metadata.discTotal,
                trackTotal: metadata.trackTotal,
                comment: normalizeDisplayText(metadata.comment),
                musicalKey: normalizeDisplayText(metadata.musicalKey),
                bpm: metadata.bpm,
                energy: normalizeDisplayText(metadata.energy),
                lyrics: metadata.lyrics,
                date: normalizeDisplayText(metadata.date),
                coverPath: metadata.coverPath,
                duration: metadata.duration ?? metadata.fileInfo?.duration ?? null,
                overallBitrate: metadata.fileInfo?.overallBitrate ?? null,
                audioBitrate: metadata.fileInfo?.audioBitrate ?? null,
                sampleRate: metadata.fileInfo?.sampleRate ?? null,
                bitDepth: metadata.fileInfo?.bitDepth ?? null,
                channels: metadata.fileInfo?.channels ?? null,
                tagType: metadata.fileInfo?.tagType ?? null,
                codec: metadata.fileInfo?.codec ?? null,
                metadataHash: metadataHash(metadata),
                contentHash: metadata.contentHash,
                fingerprintSeenAt: null,
                ...(replaced
                    ? {
                          replacedAt: existingSong.fingerprintSeenAt ?? existingSong.lastSeenAt,
                          moveOriginId: null,
                          lastUnverifiedAt: null,
                      }
                    : {}),
                normalizerVersion: NORMALIZER_VERSION,
                extractorVersion,
                tagExternalRefs: externalRefs,
                externalRefs: mergeExternalRefs([externalRefs, stored]),
                albumId,
            } satisfies Omit<typeof songsTable.$inferInsert, 'id'>

            if (existingSong) {
                tx.update(songsTable).set(songValues).where(eq(songsTable.id, songId)).run()
            } else {
                tx.insert(songsTable)
                    .values({ id: songId, ...songValues, addedAt: scannedAt })
                    .run()
            }

            reconcileAlbumMembers(tx, [existingSong?.albumId, albumId])

            tx.delete(songArtistsTable).where(eq(songArtistsTable.songId, songId)).run()
            if (songArtists.length > 0) {
                tx.insert(songArtistsTable)
                    .values(
                        songArtists.map((artistId, position) => ({
                            songId,
                            artistId,
                            role: 'primary',
                            position,
                        })),
                    )
                    .run()
            }

            tx.delete(songGenresTable).where(eq(songGenresTable.songId, songId)).run()
            if (songGenres.length > 0) {
                tx.insert(songGenresTable)
                    .values(songGenres.map(genreId => ({ songId, genreId })))
                    .run()
            }

            const detectedIssues = detectNormalizationIssues(metadata)
            const currentFingerprints = new Set(detectedIssues.map(issue => issueFingerprint(issue)))
            const existingIssues = tx
                .select()
                .from(normalizationIssuesTable)
                .where(
                    and(
                        eq(normalizationIssuesTable.entityType, 'SONG'),
                        eq(normalizationIssuesTable.entityId, songId),
                    ),
                )
                .all()
            const existingIssuesByFingerprint = new Map(
                existingIssues.map(issue => [issue.fingerprint, issue]),
            )

            let openIssues = 0
            for (const issue of detectedIssues) {
                const fingerprint = issueFingerprint(issue)
                const existingIssue = existingIssuesByFingerprint.get(fingerprint)
                if (!existingIssue || existingIssue.status != 'DISMISSED') openIssues += 1
                if (existingIssue) {
                    tx.update(normalizationIssuesTable)
                        .set({
                            issueType: issue.type,
                            field: issue.field,
                            value: issue.value,
                            lastSeenAt: scannedAt,
                            status: existingIssue.status == 'DISMISSED' ? 'DISMISSED' : 'OPEN',
                            closedAt: existingIssue.status == 'DISMISSED' ? existingIssue.closedAt : null,
                            detectorVersion: NORMALIZATION_ISSUE_DETECTOR_VERSION,
                        })
                        .where(eq(normalizationIssuesTable.id, existingIssue.id))
                        .run()
                    continue
                }

                tx.insert(normalizationIssuesTable)
                    .values({
                        id: randomUUID(),
                        entityType: 'SONG',
                        entityId: songId,
                        issueType: issue.type,
                        field: issue.field,
                        value: issue.value,
                        fingerprint,
                        status: 'OPEN',
                        firstSeenAt: scannedAt,
                        lastSeenAt: scannedAt,
                        detectorVersion: NORMALIZATION_ISSUE_DETECTOR_VERSION,
                    })
                    .run()
            }

            for (const existingIssue of existingIssues) {
                if (
                    currentFingerprints.has(existingIssue.fingerprint) ||
                    existingIssue.status == 'DISMISSED' ||
                    existingIssue.status == 'RESOLVED'
                ) {
                    continue
                }

                tx.update(normalizationIssuesTable)
                    .set({
                        status: 'DISAPPEARED',
                        closedAt: scannedAt,
                    })
                    .where(eq(normalizationIssuesTable.id, existingIssue.id))
                    .run()
            }

            return openIssues
        })
    }

    removeUnusedCatalogEntities(): void {
        this.database.db.transaction(tx => {
            // A re-read can move the last song off an album. Drop empty albums first
            // so their artist and record label links do not keep obsolete entities alive.
            tx.delete(albumsTable)
                .where(
                    notExists(
                        tx
                            .select({ id: songsTable.id })
                            .from(songsTable)
                            .where(eq(songsTable.albumId, albumsTable.id)),
                    ),
                )
                .run()
            // Keep user-confirmed resolutions even if the tag no longer appears.
            tx.delete(artistRawNamesTable)
                .where(
                    and(
                        eq(artistRawNamesTable.confirmedByUser, false),
                        notInArray(
                            artistRawNamesTable.rawText,
                            tx
                                .select({ rawText: songsTable.rawArtist })
                                .from(songsTable)
                                .where(isNotNull(songsTable.rawArtist))
                                .union(
                                    tx
                                        .select({ rawText: songsTable.rawAlbumArtist })
                                        .from(songsTable)
                                        .where(isNotNull(songsTable.rawAlbumArtist)),
                                ),
                        ),
                    ),
                )
                .run()
            tx.delete(genreRawNamesTable)
                .where(
                    and(
                        eq(genreRawNamesTable.confirmedByUser, false),
                        notInArray(
                            genreRawNamesTable.rawText,
                            tx
                                .select({ rawText: songsTable.rawGenre })
                                .from(songsTable)
                                .where(isNotNull(songsTable.rawGenre)),
                        ),
                    ),
                )
                .run()
            tx.delete(artistsTable)
                .where(
                    and(
                        notExists(
                            tx
                                .select({ artistId: songArtistsTable.artistId })
                                .from(songArtistsTable)
                                .where(eq(songArtistsTable.artistId, artistsTable.id)),
                        ),
                        notExists(
                            tx
                                .select({ artistId: albumArtistsTable.artistId })
                                .from(albumArtistsTable)
                                .where(eq(albumArtistsTable.artistId, artistsTable.id)),
                        ),
                        notExists(
                            tx
                                .select({ artistId: artistRawNameArtistsTable.artistId })
                                .from(artistRawNameArtistsTable)
                                .where(eq(artistRawNameArtistsTable.artistId, artistsTable.id)),
                        ),
                    ),
                )
                .run()
            tx.delete(genresTable)
                .where(
                    and(
                        notExists(
                            tx
                                .select({ genreId: songGenresTable.genreId })
                                .from(songGenresTable)
                                .where(eq(songGenresTable.genreId, genresTable.id)),
                        ),
                        notExists(
                            tx
                                .select({ genreId: genreRawNameGenresTable.genreId })
                                .from(genreRawNameGenresTable)
                                .where(eq(genreRawNameGenresTable.genreId, genresTable.id)),
                        ),
                    ),
                )
                .run()
            tx.delete(recordLabelsTable)
                .where(
                    and(
                        notExists(
                            tx
                                .select({ id: albumsTable.id })
                                .from(albumsTable)
                                .where(eq(albumsTable.recordLabelId, recordLabelsTable.id)),
                        ),
                        notExists(
                            tx
                                .select({ id: songsTable.id })
                                .from(songsTable)
                                .where(eq(songsTable.recordLabelText, recordLabelsTable.name)),
                        ),
                    ),
                )
                .run()
        })
    }
}

/**
 * Which songs still owe the metadata pass.
 *
 * Shared by the count and the listing on purpose — they answer the same question, and
 * when they were written out separately a condition added to one silently did not
 * reach the other.
 *
 * A file qualifies when it has never been read, when a missing cover queued it again,
 * when the file itself changed, or when it was last read by an older revision of the
 * normalizer or Rust extractor. Those clauses let changed rules reach rows already in the database: nothing
 * happens on disk, so the fingerprint alone would skip them forever.
 */
const songsNeedingMetadata = (extractorVersion: string) =>
    or(eq(songsTable.coverNeedsRefresh, true), needsAudioRead(extractorVersion))

const needsAudioRead = (extractorVersion: string) =>
    or(
        isNull(songsTable.contentHash),
        isNull(songsTable.scannedFileFingerprint),
        ne(songsTable.scannedFileFingerprint, songsTable.fileFingerprint),
        metadataRevisionMismatch(extractorVersion),
    )

/** Both the read queue and its refresh subtotal use the same revision rule. */
const metadataRevisionMismatch = (extractorVersion: string) =>
    or(
        isNull(songsTable.normalizerVersion),
        ne(songsTable.normalizerVersion, NORMALIZER_VERSION),
        isNull(songsTable.extractorVersion),
        ne(songsTable.extractorVersion, extractorVersion),
    )

/** Legacy identity uses persisted tag values; file and artwork locations are deliberately absent. */
const legacyMoveKey = (song: DbSong, includeDiscFields = true): string =>
    stableHash({
        size: song.size,
        title: normalizeDisplayText(song.rawTitle),
        artist: normalizeDisplayText(song.rawArtist),
        album: normalizeDisplayText(song.rawAlbumTitle),
        albumArtist: normalizeDisplayText(song.rawAlbumArtist),
        genre: normalizeDisplayText(song.rawGenre),
        label: normalizeDisplayText(song.rawRecordLabel),
        catalogNumber: song.catalogNumber,
        year: yearFromMetadata(song),
        // The extractor treats zero positions as unknown, including historical rows.
        track: song.trackNumber === 0 ? null : song.trackNumber,
        ...(includeDiscFields
            ? { discNumber: song.discNumber, discTotal: song.discTotal, trackTotal: song.trackTotal }
            : {}),
        comment: song.comment,
        musicalKey: song.musicalKey,
        bpm: song.bpm,
        energy: song.energy,
        lyrics: song.lyrics,
        date: song.date,
        duration: song.duration,
        overallBitrate: song.overallBitrate,
        audioBitrate: song.audioBitrate,
        sampleRate: song.sampleRate,
        bitDepth: song.bitDepth,
        channels: song.channels,
        tagType: song.tagType,
        codec: song.codec,
    })

/** Missing songs retain membership. Recompute date and all confirmed member credits. */
const reconcileAlbumMembers = (
    tx: Pick<DatabaseClient['db'], 'select' | 'update' | 'delete' | 'insert'>,
    albumIds: (string | null | undefined)[],
): void => {
    for (const affectedAlbumId of new Set(albumIds.filter((id): id is string => id != null))) {
        const members = tx
            .select({
                dateAdded: max(songsTable.createdAt),
            })
            .from(songsTable)
            .where(eq(songsTable.albumId, affectedAlbumId))
            .get()
        // Another track can rejoin this album later in the same scan.
        // Keep its ID until removeUnusedCatalogEntities runs at completion.
        tx.update(albumsTable)
            .set({ dateAdded: members?.dateAdded ?? null })
            .where(eq(albumsTable.id, affectedAlbumId))
            .run()
        // Member aliases may have distinct user-confirmed resolutions even
        // when their normalized album identity agrees. Retain every credit.
        const credits = tx
            .select({ artistId: artistRawNameArtistsTable.artistId })
            .from(songsTable)
            .innerJoin(artistRawNamesTable, eq(artistRawNamesTable.rawText, songsTable.rawAlbumArtist))
            .innerJoin(
                artistRawNameArtistsTable,
                eq(artistRawNameArtistsTable.artistRawNameId, artistRawNamesTable.id),
            )
            .innerJoin(artistsTable, eq(artistsTable.id, artistRawNameArtistsTable.artistId))
            .where(eq(songsTable.albumId, affectedAlbumId))
            .groupBy(artistRawNameArtistsTable.artistId)
            .orderBy(
                asc(min(artistRawNameArtistsTable.position)),
                asc(artistsTable.name),
                asc(artistsTable.id),
            )
            .all()
        tx.delete(albumArtistsTable).where(eq(albumArtistsTable.albumId, affectedAlbumId)).run()
        if (credits.length > 0)
            tx.insert(albumArtistsTable)
                .values(
                    credits.map((credit, position) => ({
                        albumId: affectedAlbumId,
                        artistId: credit.artistId,
                        role: 'primary',
                        position,
                    })),
                )
                .run()
    }
}
