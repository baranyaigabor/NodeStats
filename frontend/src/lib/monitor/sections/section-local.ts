/**
 * Source of the sections of the local desktop machine. The desktop shell hands the sections its local
 * collector gathered next to the sample (`LocalSnapshot.sections`), so the panels work without an account and
 * without a server. A shell that predates the sections, and a browser, simply report none: every section then
 * reads as "never reported".
 * @module
 */
import { desktopPlatform } from '@/lib/native/desktop'
import { unknownSection, type NodeSection, type SectionTransport } from './section-model'
import { SectionListResponseSchema } from './section-wire'

/**
 * Reads the sections of a local snapshot with the same tolerant reader the server responses use.
 * @param sections Value of `LocalSnapshot.sections`, by section name.
 * @returns The sections the snapshot names, or none when the field is absent or not a table of sections.
 */
export function sectionsFromLocalSnapshot(sections: unknown): readonly NodeSection[] {
    if (sections === undefined || sections === null) return []
    const parsed = SectionListResponseSchema.safeParse({ sections })
    return parsed.success ? parsed.data : []
}

async function listLocalSections(_nodeId: string, signal: AbortSignal): Promise<readonly NodeSection[]> {
    const platform = desktopPlatform()
    if (platform === undefined) return []
    const snapshot = await platform.localSnapshot()
    signal.throwIfAborted()
    return sectionsFromLocalSnapshot(snapshot.sections)
}

async function readLocalSection(nodeId: string, name: string, signal: AbortSignal): Promise<NodeSection> {
    const sections = await listLocalSections(nodeId, signal)
    return sections.find((section) => section.name === name) ?? unknownSection(name)
}

/** Transport of the local desktop machine, the second source behind the section hooks. */
export const localSectionTransport: SectionTransport = { list: listLocalSections, read: readLocalSection }
