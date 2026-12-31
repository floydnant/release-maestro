import {
    type DiagnosticRecord,
    type DiagnosticEntry,
    diagnosticFields,
    recordSchema,
} from '@release-maestro/core'

declare const __BUILD_REVISION__: string
const revision = typeof __BUILD_REVISION__ === 'string' ? __BUILD_REVISION__ : undefined

const severity = { debug: 5, info: 9, warn: 13, error: 17 }

/** Version 1 stores times in Unix milliseconds. Convert only at the OTel boundary. */
export function toLogRecord(record: DiagnosticRecord) {
    const { v, version, source, sessionId, seq, level, time, observed, event, scope, fields } = record
    return {
        Timestamp: BigInt(time) * 1000000n,
        ObservedTimestamp: BigInt(observed) * 1000000n,
        SeverityText: level.toUpperCase(),
        SeverityNumber: severity[level],
        EventName: event,
        InstrumentationScope: { name: scope },
        Resource: {
            'service.name': 'release-maestro',
            'service.version': version,
            ...(record.revision ? { 'vcs.ref.head.revision': record.revision } : {}),
        },
        Attributes: { ...fields, source, sessionId, seq, v },
    }
}

export function localRecord(
    entry: DiagnosticEntry,
    source: DiagnosticRecord['source'],
    sessionId: string,
    seq: number,
    version: string,
    observed = Date.now(),
): DiagnosticRecord {
    return {
        ...entry,
        ...(revision ? { revision } : {}),
        fields: diagnosticFields(entry.fields),
        source,
        sessionId,
        seq,
        version,
        observed,
        v: 1,
    }
}

export function readRecord(line: string): DiagnosticRecord | undefined {
    try {
        const result = recordSchema.safeParse(JSON.parse(line))
        if (result.success) return { ...result.data, fields: diagnosticFields(result.data.fields) }
    } catch {
        /* Ignore a torn line and retain its neighbours. */
    }
    return undefined
}
