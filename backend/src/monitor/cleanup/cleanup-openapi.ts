import {
    CleanupApprovalInputSchema,
    CleanupChoiceInputSchema,
    CleanupChoiceRecordResultSchema,
    CleanupDryRunInputSchema,
    CleanupInventoryViewSchema,
    CleanupJobListSchema,
    CleanupJobSchema,
    CleanupPinSuggestionListSchema,
    CleanupProtectionInputSchema,
    CleanupProtectionListSchema,
    CleanupProtectionSchema,
    CleanupRetryInputSchema,
} from '@fullstack-starter/shared'
import type { OperationDocument, OperationFactory } from '../energy/energy-openapi.js'

const REFUSALS = ['403', '409', '422'] as const

function withRefusals(operation: OperationDocument): OperationDocument {
    const problem = operation.responses['404']!
    return {
        ...operation,
        responses: { ...operation.responses, ...Object.fromEntries(REFUSALS.map((status) => [status, problem])) },
    }
}

/**
 * Documents the cleanup routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries the node UUID.
 */
export function cleanupOperations(operation: OperationFactory, idParameter: object): Record<string, OperationDocument> {
    const jobParameter = { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
    const protectionParameter = {
        name: 'protectionId',
        in: 'path',
        required: true,
        schema: { type: 'string', format: 'uuid' },
    }
    const suggestionParameter = {
        name: 'suggestionId',
        in: 'path',
        required: true,
        schema: { type: 'string', format: 'uuid' },
    }
    return {
        'get /api/monitor/nodes/{id}/cleanup/inventory': {
            ...operation(
                'getCleanupInventory',
                'Read the objects the agent offers for cleanup, each with the reason it cannot be selected',
                CleanupInventoryViewSchema,
            ),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/cleanup/protections': {
            ...operation(
                'listCleanupProtections',
                'List the explicit object pins and pattern protections configured for a node',
                CleanupProtectionListSchema,
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/protections': {
            ...withRefusals(
                operation(
                    'addCleanupProtection',
                    'Pin a cleanup object or add a repository/project volume protection pattern for a node',
                    CleanupProtectionSchema,
                    CleanupProtectionInputSchema,
                    undefined,
                    201,
                ),
            ),
            parameters: [idParameter],
        },
        'delete /api/monitor/nodes/{id}/cleanup/protections/{protectionId}': {
            operationId: 'deleteCleanupProtection',
            tags: operation(
                'deleteCleanupProtection',
                'Remove one cleanup protection rule from a node',
                CleanupProtectionSchema,
            ).tags,
            summary: 'Remove one cleanup protection rule from a node',
            parameters: [idParameter, protectionParameter],
            responses: {
                '204': { description: 'Cleanup protection removed' },
                '401': operation('deleteCleanupProtection', '', CleanupProtectionSchema).responses['401']!,
                '404': operation('deleteCleanupProtection', '', CleanupProtectionSchema).responses['404']!,
            },
        },
        'get /api/monitor/nodes/{id}/cleanup/suggestions': {
            ...operation(
                'listCleanupSuggestions',
                'List active pin suggestions for objects or patterns repeatedly unticked after Select recommended',
                CleanupPinSuggestionListSchema,
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/choices/untick': {
            ...withRefusals(
                operation(
                    'recordCleanupUntick',
                    'Record that the user unticked an object or pattern after Select recommended',
                    CleanupChoiceRecordResultSchema,
                    CleanupChoiceInputSchema,
                    undefined,
                    200,
                ),
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/suggestions/{suggestionId}/dismiss': {
            operationId: 'dismissCleanupSuggestion',
            tags: operation(
                'dismissCleanupSuggestion',
                'Dismiss a cleanup pin suggestion for a node',
                CleanupProtectionSchema,
            ).tags,
            summary: 'Dismiss a cleanup pin suggestion for a node',
            parameters: [idParameter, suggestionParameter],
            responses: {
                '204': { description: 'Cleanup suggestion dismissed' },
                '401': operation('dismissCleanupSuggestion', '', CleanupProtectionSchema).responses['401']!,
                '404': operation('dismissCleanupSuggestion', '', CleanupProtectionSchema).responses['404']!,
            },
        },
        'get /api/monitor/nodes/{id}/cleanup/jobs': {
            ...operation('listCleanupJobs', 'List the cleanup jobs of a node, newest first', CleanupJobListSchema),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/cleanup/jobs/{jobId}': {
            ...operation('getCleanupJob', 'Read one cleanup job with the result of every item', CleanupJobSchema),
            parameters: [idParameter, jobParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/dry-runs': {
            ...withRefusals(
                operation(
                    'startCleanupDryRun',
                    'Start a dry run of objects selected one by one. Nothing is removed',
                    CleanupJobSchema,
                    CleanupDryRunInputSchema,
                    undefined,
                    202,
                ),
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/approvals': {
            ...withRefusals(
                operation(
                    'approveCleanup',
                    'Approve a fresh dry run and create the one job that removes what it would remove',
                    CleanupJobSchema,
                    CleanupApprovalInputSchema,
                    undefined,
                    202,
                ),
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/cleanup/jobs/{jobId}/retry': {
            ...withRefusals(
                operation(
                    'retryCleanup',
                    'Retry only the failed items of a partial or failed cleanup job',
                    CleanupJobSchema,
                    CleanupRetryInputSchema,
                    undefined,
                    202,
                ),
            ),
            parameters: [idParameter, jobParameter],
        },
    }
}
