/**
 * HTTP transport of the section API, read through the generated client: `GET /monitor/nodes/:id/sections` and
 * `GET /monitor/nodes/:id/sections/:name`. The generated client reaches the server and the readers of
 * `section-wire.ts` turn the answer into the client model, so a change of the response shape touches the
 * generated types and that file only.
 * @module
 */
import { SECTION_NAME_PATTERN } from '@fullstack-starter/shared'
import { getNodeSection, listNodeSections } from '@/lib/api/generated/client'
import { ApiError } from '@/lib/api/errors'
import { unknownSection, type NodeSection, type SectionTransport } from './section-model'
import { SectionListResponseSchema, sectionResponseSchema } from './section-wire'

const NOT_FOUND = 404

function isNotFound(cause: unknown): boolean {
    return cause instanceof ApiError && cause.status === NOT_FOUND
}

async function listSections(nodeId: string, signal: AbortSignal): Promise<readonly NodeSection[]> {
    try {
        return SectionListResponseSchema.parse(await listNodeSections(encodeURIComponent(nodeId), { signal }))
    } catch (cause) {
        if (isNotFound(cause)) return []
        throw cause
    }
}

async function readSection(nodeId: string, name: string, signal: AbortSignal): Promise<NodeSection> {
    if (!SECTION_NAME_PATTERN.test(name)) throw new Error(`Invalid section name: ${name}`)
    try {
        return sectionResponseSchema(name).parse(await getNodeSection(encodeURIComponent(nodeId), name, { signal }))
    } catch (cause) {
        if (isNotFound(cause)) return unknownSection(name)
        throw cause
    }
}

/**
 * Transport that reads the section API of the backend. A node the server does not know, and a server that has
 * no section API yet, both read as "never reported": the sections of a node are `unknown`, never an error and
 * never zero. A section the node never reported is an `unknown` answer of the server itself.
 */
export const httpSectionTransport: SectionTransport = { list: listSections, read: readSection }
