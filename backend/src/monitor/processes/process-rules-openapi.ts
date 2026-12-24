import {
    ProcessRuleInputSchema,
    ProcessRuleListQuerySchema,
    ProcessRuleListSchema,
    ProcessRuleSchema,
    ProcessRuleUpdateSchema,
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
 * Documents the process alert rule routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function processRulesOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: SchemaConverter,
): Record<string, OperationDocument> {
    const ruleParameter = pathParameter(idParameter, 'id', 'Process alert rule ID')
    return {
        'get /api/monitor/process-rules': {
            ...operation('listProcessRules', 'List the process alert rules of your account', ProcessRuleListSchema),
            parameters: queryParameters(ProcessRuleListQuerySchema, schema),
        },
        'post /api/monitor/process-rules': operation(
            'createProcessRule',
            'Create a process alert rule for a node',
            ProcessRuleSchema,
            ProcessRuleInputSchema,
            undefined,
            201,
        ),
        'patch /api/monitor/process-rules/{id}': {
            ...operation(
                'updateProcessRule',
                'Update a process alert rule',
                ProcessRuleSchema,
                ProcessRuleUpdateSchema,
            ),
            parameters: [ruleParameter],
        },
        'delete /api/monitor/process-rules/{id}': {
            ...operation('deleteProcessRule', 'Delete a process alert rule and close its incidents', removed),
            parameters: [ruleParameter],
        },
    }
}
