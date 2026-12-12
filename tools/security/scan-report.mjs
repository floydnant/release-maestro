import { z } from 'zod'

// The scanner and the remediation planner exchange the same package and advisory identifiers.
const identifier = z.string().regex(/^\S+$/)
const packageFields = { ecosystem: identifier, name: identifier, version: identifier }
const vulnerability = z.object({
    id: identifier,
    modified: z.string().optional(),
    summary: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    severity: z.array(z.unknown()).optional(),
    affected: z
        .array(
            z.object({
                database_specific: z.object({ informational: z.string().optional() }).optional(),
            }),
        )
        .optional(),
})

export const scanResults = z.array(
    z.object({
        source: z.object({ path: z.string() }),
        packages: z.array(
            z.object({
                package: z.looseObject(packageFields),
                vulnerabilities: z.array(vulnerability).optional(),
            }),
        ),
    }),
)

export const findingsReport = z.array(
    z.looseObject({
        ...packageFields,
        id: identifier,
        status: z.enum(['blocked', 'accepted', 'informational']),
        reason: z.string().optional(),
        expires: z.string().optional(),
        summary: z.string().optional(),
    }),
)

/** @typedef {z.infer<typeof vulnerability>} Vulnerability */
/** @typedef {z.infer<typeof findingsReport>[number]} Finding */
