import {
    NodeServiceMapSchema,
    ServiceMapCompareQuerySchema,
    ServiceMapComparisonSchema,
    ServiceMapSnapshotListSchema,
} from '@fullstack-starter/shared'
import {
    queryParameters,
    type OperationDocument,
    type OperationFactory,
    type SchemaConverter,
} from '../event-support/openapi-support.js'

/**
 * Documents the service map routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function serviceMapOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    return {
        'get /api/monitor/nodes/{id}/service-map': {
            ...operation(
                'getNodeServiceMap',
                'Read the latest service map of a node with its freshness and access state',
                NodeServiceMapSchema,
            ),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/service-map/snapshots': {
            ...operation(
                'listServiceMapSnapshots',
                'List the stored earlier topologies of a node, newest first',
                ServiceMapSnapshotListSchema,
            ),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/service-map/compare': {
            ...operation(
                'compareServiceMap',
                'Compare an earlier topology with the latest service map of a node',
                ServiceMapComparisonSchema,
            ),
            parameters: [idParameter, ...queryParameters(ServiceMapCompareQuerySchema, schema)],
        },
    }
}
