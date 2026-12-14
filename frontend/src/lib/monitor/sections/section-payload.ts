/**
 * Typed reading of a section payload.
 * @module
 */
import type { z } from 'zod'
import { hasSectionData, type NodeSection } from './section-model'

/**
 * Reads the payload of a section with the schema of its panel. A section without data, and a payload that does
 * not match the schema, both read as "no data" instead of throwing, so one malformed section never breaks the
 * panel around it.
 * @param section Section to read, or `undefined` while it is loading.
 * @param schema Schema of the payload fields.
 * @returns The parsed payload, or `undefined`.
 */
export function parseSectionPayload<Payload>(
    section: NodeSection | undefined,
    schema: z.ZodType<Payload>,
): Payload | undefined {
    if (section === undefined || !hasSectionData(section)) return undefined
    const parsed = schema.safeParse(section.payload)
    return parsed.success ? parsed.data : undefined
}
