import { ProcessHistoryQuerySchema, ProcessHistoryResponseSchema } from '@fullstack-starter/shared'
import {
    queryParameters,
    type OperationDocument,
    type OperationFactory,
    type SchemaConverter,
} from '../event-support/openapi-support.js'

/**
 * Documents the stored process history route of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a node UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function processHistoryOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    const query = queryParameters(ProcessHistoryQuerySchema, schema)
    return {
        'get /api/monitor/nodes/{id}/processes/history': {
            ...operation(
                'getNodeProcessHistory',
                'List the busiest processes for a node across a time range, and optional per-minute series for one entry',
                ProcessHistoryResponseSchema,
            ),
            parameters: [idParameter, ...query],
        },
    }
}
