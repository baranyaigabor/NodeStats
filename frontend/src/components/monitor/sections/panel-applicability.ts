/**
 * Helpers for the `appliesTo` check of optional panels: a panel for hardware that many hosts do not have
 * stays out of the host detail until there is something to say. A section the host never reported, and one
 * the platform does not have, leave the panel out. A denied section keeps it, because a missing permission is
 * something the viewer can act on.
 * @module
 */
import type { z } from 'zod'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'

/**
 * Decides whether a panel with one section applies.
 * @param section Section of the panel, `undefined` while it is not known.
 * @param schema Schema of the payload.
 * @param hasContent Whether the payload has anything to show.
 */
export function appliesWhenReported<Payload>(
    section: NodeSection | undefined,
    schema: z.ZodType<Payload>,
    hasContent: (payload: Payload) => boolean,
): boolean {
    if (section === undefined) return false
    if (section.freshness === 'denied') return true
    const payload = parseSectionPayload(section, schema)
    return payload !== undefined && hasContent(payload)
}
