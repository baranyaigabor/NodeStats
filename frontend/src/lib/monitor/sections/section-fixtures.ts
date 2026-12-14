/**
 * Typed fixture adapter behind the section hooks. Panels and tests plug it in through the transport provider,
 * so a panel can be built and checked before the host reports its section.
 * @module
 */
import { unknownSection, type NodeSection, type SectionTransport } from './section-model'

/** Section data of one node by section name. */
export type NodeSectionFixtures = Readonly<Record<string, Omit<NodeSection, 'name'>>>

/** Section data of every known node by node id. */
export type SectionFixtures = Readonly<Record<string, NodeSectionFixtures>>

/** Options of the fixture transport. */
export interface FixtureTransportOptions {
    /** Called for every read, so a test can count requests. */
    onRead?: (nodeId: string, name: string | undefined) => void
    /** Makes every read fail with this message. */
    failWith?: string
}

function named(name: string, fixture: Omit<NodeSection, 'name'>): NodeSection {
    return { ...fixture, name }
}

/**
 * Creates a transport that serves fixtures. A node or section without a fixture reads as never reported.
 * @param fixtures Section data by node id and section name.
 * @param options Hooks for tests.
 */
export function createFixtureTransport(
    fixtures: SectionFixtures,
    options: FixtureTransportOptions = {},
): SectionTransport {
    function guard(nodeId: string, name?: string) {
        options.onRead?.(nodeId, name)
        if (options.failWith !== undefined) throw new Error(options.failWith)
    }
    return {
        async list(nodeId) {
            guard(nodeId)
            return Object.entries(fixtures[nodeId] ?? {}).map(([name, fixture]) => named(name, fixture))
        },
        async read(nodeId, name) {
            guard(nodeId, name)
            const fixture = fixtures[nodeId]?.[name]
            return fixture ? named(name, fixture) : unknownSection(name)
        },
    }
}
