import { LOG_STREAM_EVENT_NAMES, LogStreamQuerySchema } from '@fullstack-starter/shared'
import type { z } from 'zod'
import type { OperationDocument } from '../energy/energy-openapi.js'

type SchemaBuilder = (value: z.ZodType, io: 'input' | 'output') => object

/**
 * Documents the browser endpoints of the log stream.
 *
 * @param nodeParam The `id` path parameter.
 * @param problem The stable error response.
 * @param schema Converts a zod schema to JSON schema.
 * @returns The operations keyed like the OpenAPI contract.
 */
export function logOperations(
    nodeParam: object,
    problem: object,
    schema: SchemaBuilder,
): Record<string, OperationDocument> {
    const query = Object.entries(LogStreamQuerySchema.shape).map(([name, field]) => ({
        name,
        in: 'query',
        required: false,
        schema: schema(field, 'input'),
    }))
    const resumeHeader = {
        name: 'Last-Event-ID',
        in: 'header',
        required: false,
        schema: { type: 'string', pattern: '^\\d{1,15}$' },
        description: 'Sequence of the last event the browser saw. EventSource sends it by itself when it reconnects.',
    }
    return {
        'get /api/monitor/nodes/{id}/logs/stream': {
            operationId: 'streamWorkloadLogs',
            tags: ['monitoring'],
            summary: 'Follow the logs of one workload as server-sent events',
            security: [{ session: [] }],
            parameters: [nodeParam, ...query, resumeHeader],
            responses: {
                200: {
                    description: `Server-sent events named ${LOG_STREAM_EVENT_NAMES.join(', ')}. The payloads are documented in docs/spec/control-protocol.md`,
                    content: { 'text/event-stream': { schema: { type: 'string' } } },
                },
                400: problem,
                401: problem,
                403: problem,
                404: problem,
                409: problem,
                410: problem,
                429: problem,
            },
        },
        'delete /api/monitor/nodes/{id}/logs/streams/{streamId}': {
            operationId: 'cancelWorkloadLogStream',
            tags: ['monitoring'],
            summary: 'End one log stream before its window closes',
            security: [{ session: [] }],
            parameters: [
                nodeParam,
                { name: 'streamId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            ],
            responses: { 204: { description: 'The stream ended' }, 400: problem, 401: problem, 404: problem },
        },
    }
}
