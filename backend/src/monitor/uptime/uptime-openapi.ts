import {
    AccountUptimeSchema,
    NodeUptimeSchema,
    UptimeEventListSchema,
    UptimeHistorySchema,
    UptimeListQuerySchema,
    UptimeRuleInputSchema,
    UptimeRuleListSchema,
    UptimeRuleSchema,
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
 * Documents the uptime, TLS certificate and uptime rule routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function uptimeOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    const query = queryParameters(UptimeListQuerySchema, schema)
    const ruleParameter = pathParameter(idParameter, 'id', 'Uptime rule ID')
    return {
        'get /api/monitor/uptime': operation(
            'getAccountUptime',
            'Read the latest state of the uptime and TLS checks of all your nodes',
            AccountUptimeSchema,
        ),
        'get /api/monitor/uptime/rules': operation(
            'listUptimeRules',
            'List the TLS expiry and check down alert rules of your account',
            UptimeRuleListSchema,
        ),
        'post /api/monitor/uptime/rules': operation(
            'createUptimeRule',
            'Create a TLS expiry or check down alert rule',
            UptimeRuleSchema,
            UptimeRuleInputSchema,
        ),
        'put /api/monitor/uptime/rules/{id}': {
            ...operation(
                'updateUptimeRule',
                'Replace a TLS expiry or check down alert rule',
                UptimeRuleSchema,
                UptimeRuleInputSchema,
            ),
            parameters: [ruleParameter],
        },
        'delete /api/monitor/uptime/rules/{id}': {
            ...operation('deleteUptimeRule', 'Delete an uptime alert rule and close its incidents', removed),
            parameters: [ruleParameter],
        },
        'get /api/monitor/nodes/{id}/uptime': {
            ...operation(
                'getNodeUptime',
                'Read the latest state of the uptime and TLS checks of a node',
                NodeUptimeSchema,
            ),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/uptime/events': {
            ...operation(
                'getNodeUptimeEvents',
                'List the state changes and certificate events of the checks of a node',
                UptimeEventListSchema,
            ),
            parameters: [idParameter, ...query],
        },
        'get /api/monitor/nodes/{id}/uptime/{checkId}/history': {
            ...operation('getUptimeCheckHistory', 'List the recent results of one check', UptimeHistorySchema),
            parameters: [idParameter, pathParameter(idParameter, 'checkId', 'Check ID'), ...query],
        },
    }
}
