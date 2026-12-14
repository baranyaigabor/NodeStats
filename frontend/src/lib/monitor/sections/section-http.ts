/**
 * HTTP transport of the section API: `GET /monitor/nodes/:id/sections` and
 * `GET /monitor/nodes/:id/sections/:name`. The response readers live in `section-wire.ts`, so a change of the
 * response shape touches that file only.
 * @module
 */
import { SECTION_NAME_PATTERN } from '@fullstack-starter/shared'
import { apiRequest } from '@/lib/api/api-helper'
import { ApiError } from '@/lib/api/errors'
import { apiUrl } from '@/lib/api/url'
import { unknownSection, type NodeSection, type SectionTransport } from './section-model'
import { SectionListResponseSchema, sectionResponseSchema } from './section-wire'

const NOT_FOUND = 404

function nodeSectionsUrl(nodeId: string): string {
    return apiUrl(`/monitor/nodes/${encodeURIComponent(nodeId)}/sections`)
}

function isNotFound(cause: unknown): boolean {
    return cause instanceof ApiError && cause.status === NOT_FOUND
}

async function listSections(nodeId: string, signal: AbortSignal): Promise<readonly NodeSection[]> {
    try {
        return await apiRequest(nodeSectionsUrl(nodeId), SectionListResponseSchema, { signal })
    } catch (cause) {
        if (isNotFound(cause)) return []
        throw cause
    }
}

async function readSection(nodeId: string, name: string, signal: AbortSignal): Promise<NodeSection> {
    if (!SECTION_NAME_PATTERN.test(name)) throw new Error(`Invalid section name: ${name}`)
    try {
        return await apiRequest(`${nodeSectionsUrl(nodeId)}/${name}`, sectionResponseSchema(name), { signal })
    } catch (cause) {
        if (isNotFound(cause)) return unknownSection(name)
        throw cause
    }
}

/**
 * Transport that reads the section API of the backend. A node or a section the server does not know, and a
 * server that has no section API yet, both read as "never reported": the sections of a node are `unknown`,
 * never an error and never zero.
 */
export const httpSectionTransport: SectionTransport = { list: listSections, read: readSection }
