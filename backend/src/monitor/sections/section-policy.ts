import { SECTION_MAX_BYTES, SECTION_NAME_PATTERN } from '@fullstack-starter/shared'
import { z } from 'zod'

const MS_PER_HOUR = 3_600_000

/** Hours a stored section is kept after it was last received, unless its name has an override. */
export const SECTION_RETENTION_HOURS_DEFAULT = 168

/** Highest number of hours any section may be kept. */
export const SECTION_RETENTION_HOURS_MAX = 8_760

/** Retention overrides that apply unless the environment sets the same name. Process lists are short lived. */
export const SECTION_RETENTION_OVERRIDE_HOURS_DEFAULT: Readonly<Record<string, number>> = { processSample: 0.25 }

/** Default most bytes of section payloads one node may hold. */
export const SECTION_NODE_BUDGET_BYTES_DEFAULT = 2_097_152

/** Highest budget that can be configured per node. */
export const SECTION_NODE_BUDGET_BYTES_MAX = 33_554_432

/** Default most sections one node may hold. */
export const SECTION_MAX_PER_NODE_DEFAULT = 64

/** Highest number of sections per node that can be configured. */
export const SECTION_MAX_PER_NODE_MAX = 256

const retentionHours = z.coerce.number().positive().max(SECTION_RETENTION_HOURS_MAX)

const OverridesSchema = z
    .string()
    .default('')
    .transform((text, context) => {
        const entries: [string, number][] = []
        for (const part of text.split(',').filter((value) => value.trim() !== '')) {
            const [name = '', hours = ''] = part.split('=').map((value) => value.trim())
            const parsed = retentionHours.safeParse(hours)
            if (!SECTION_NAME_PATTERN.test(name) || !parsed.success) {
                context.addIssue({ code: 'custom', message: `Invalid section retention override "${part.trim()}"` })
                return z.NEVER
            }
            entries.push([name, parsed.data])
        }
        return Object.fromEntries(entries)
    })

const SectionEnvironmentSchema = z.object({
    NODESTATS_SECTION_RETENTION_HOURS: retentionHours.default(SECTION_RETENTION_HOURS_DEFAULT),
    NODESTATS_SECTION_RETENTION_OVERRIDES: OverridesSchema,
    NODESTATS_SECTION_NODE_BUDGET_BYTES: z.coerce
        .number()
        .int()
        .min(SECTION_MAX_BYTES)
        .max(SECTION_NODE_BUDGET_BYTES_MAX)
        .default(SECTION_NODE_BUDGET_BYTES_DEFAULT),
    NODESTATS_SECTION_MAX_PER_NODE: z.coerce
        .number()
        .int()
        .min(1)
        .max(SECTION_MAX_PER_NODE_MAX)
        .default(SECTION_MAX_PER_NODE_DEFAULT),
})

/** Retention and size limits of the stored sections. */
export interface SectionPolicy {
    retentionMs: number
    overridesMs: ReadonlyMap<string, number>
    nodeBudgetBytes: number
    maxSectionsPerNode: number
}

/** Injection token of the {@link SectionPolicy}. */
export const SECTION_POLICY = Symbol('SECTION_POLICY')

/**
 * Reads the section limits from the environment: `NODESTATS_SECTION_RETENTION_HOURS`,
 * `NODESTATS_SECTION_RETENTION_OVERRIDES` (`name=hours,name=hours`), `NODESTATS_SECTION_NODE_BUDGET_BYTES` and
 * `NODESTATS_SECTION_MAX_PER_NODE`.
 *
 * @param environment The process environment.
 * @returns The validated policy.
 * @throws ZodError when a value is out of range or malformed.
 */
export function sectionPolicyFromEnvironment(environment: NodeJS.ProcessEnv): SectionPolicy {
    const parsed = SectionEnvironmentSchema.parse(environment)
    const hours = { ...SECTION_RETENTION_OVERRIDE_HOURS_DEFAULT, ...parsed.NODESTATS_SECTION_RETENTION_OVERRIDES }
    return {
        retentionMs: parsed.NODESTATS_SECTION_RETENTION_HOURS * MS_PER_HOUR,
        overridesMs: new Map(Object.entries(hours).map(([name, value]) => [name, value * MS_PER_HOUR])),
        nodeBudgetBytes: parsed.NODESTATS_SECTION_NODE_BUDGET_BYTES,
        maxSectionsPerNode: parsed.NODESTATS_SECTION_MAX_PER_NODE,
    }
}
