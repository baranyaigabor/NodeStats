import { AccountDriftSchema, DriftQuerySchema, NodeDriftSchema } from '@fullstack-starter/shared'
import {
    queryParameters,
    type OperationDocument,
    type OperationFactory,
    type SchemaConverter,
} from '../event-support/openapi-support.js'

/**
 * Documents the drift log routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function driftOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    const query = queryParameters(DriftQuerySchema, schema)
    return {
        'get /api/monitor/drift': {
            ...operation(
                'getAccountDrift',
                'List the configuration changes of all your nodes, newest first',
                AccountDriftSchema,
            ),
            parameters: query,
        },
        'get /api/monitor/nodes/{id}/drift': {
            ...operation('getNodeDrift', 'List the configuration changes of one node, newest first', NodeDriftSchema),
            parameters: [idParameter, ...query],
        },
    }
}
