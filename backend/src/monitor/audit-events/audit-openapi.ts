import {
    AuditQuerySchema,
    AuditRuleInputSchema,
    AuditRuleListSchema,
    AuditRuleSchema,
    NodeAuditEventsSchema,
    NodeAuditSummarySchema,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import {
    pathParameter,
    queryParameters,
    type OperationDocument,
    type OperationFactory,
    type SchemaConverter,
} from '../event-support/openapi-support.js'

const removed = z.object({ ok: z.literal(true) })

/**
 * Documents the authentication event and failed authentication rule routes of the monitoring API.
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
    const ruleParameter = pathParameter(idParameter, 'id', 'Authentication rule ID')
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
        'get /api/monitor/audit/rules': operation(
            'listAuditRules',
            'List the failed authentication burst alert rules of your account',
            AuditRuleListSchema,
        ),
        'post /api/monitor/audit/rules': operation(
            'createAuditRule',
            'Create a failed authentication burst alert rule',
            AuditRuleSchema,
            AuditRuleInputSchema,
        ),
        'put /api/monitor/audit/rules/{id}': {
            ...operation(
                'updateAuditRule',
                'Replace a failed authentication burst alert rule',
                AuditRuleSchema,
                AuditRuleInputSchema,
            ),
            parameters: [ruleParameter],
        },
        'delete /api/monitor/audit/rules/{id}': {
            ...operation(
                'deleteAuditRule',
                'Delete a failed authentication burst alert rule and close its incidents',
                removed,
            ),
            parameters: [ruleParameter],
        },
    }
}
