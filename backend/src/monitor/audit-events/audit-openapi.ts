import { AuditQuerySchema, NodeAuditEventsSchema, NodeAuditSummarySchema } from '@fullstack-starter/shared'
import {
    queryParameters,
    type OperationDocument,
    type OperationFactory,
    type SchemaConverter,
} from '../event-support/openapi-support.js'

/**
 * Documents the authentication event routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function auditOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    const query = queryParameters(AuditQuerySchema, schema)
    return {
        'get /api/monitor/nodes/{id}/audit-events': {
            ...operation(
                'getNodeAuditEvents',
                'List the aggregated authentication events of a node with the state of their sources',
                NodeAuditEventsSchema,
            ),
            parameters: [idParameter, ...query],
        },
        'get /api/monitor/nodes/{id}/audit-events/summary': {
            ...operation(
                'getNodeAuditSummary',
                'Summarize the authentication events of a node by kind and service',
                NodeAuditSummarySchema,
            ),
            parameters: [idParameter, ...query],
        },
    }
}
