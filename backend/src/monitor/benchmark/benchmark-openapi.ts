import {
    BenchmarkComparisonSchema,
    BenchmarkHistorySchema,
    BenchmarkRunSchema,
    BenchmarkStartInputSchema,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import type { OperationDocument, OperationFactory } from '../energy/energy-openapi.js'

const REFUSALS = ['403', '422', '429'] as const

function withRefusals(operation: OperationDocument): OperationDocument {
    const problem = operation.responses['404']!
    return {
        ...operation,
        responses: { ...operation.responses, ...Object.fromEntries(REFUSALS.map((status) => [status, problem])) },
    }
}

/**
 * Documents the benchmark routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries the node UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function benchmarkOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: (value: z.ZodType, io: 'input' | 'output') => object,
): Record<string, OperationDocument> {
    const runParameter = { name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }
    return {
        'get /api/monitor/nodes/{id}/benchmarks': {
            ...operation(
                'listBenchmarkRuns',
                'List the benchmark runs of a node, newest first',
                BenchmarkHistorySchema,
            ),
            parameters: [idParameter],
        },
        'post /api/monitor/nodes/{id}/benchmarks': {
            ...withRefusals(
                operation(
                    'startBenchmarkRun',
                    'Start one benchmark run on a node. Repeating a run id changes nothing',
                    BenchmarkRunSchema,
                    BenchmarkStartInputSchema,
                    undefined,
                    202,
                ),
            ),
            parameters: [idParameter],
        },
        'get /api/monitor/nodes/{id}/benchmarks/{runId}': {
            ...operation('getBenchmarkRun', 'Read one benchmark run with its report', BenchmarkRunSchema),
            parameters: [idParameter, runParameter],
        },
        'post /api/monitor/nodes/{id}/benchmarks/{runId}/cancel': {
            ...operation(
                'cancelBenchmarkRun',
                'Ask a queued or running benchmark to stop',
                BenchmarkRunSchema,
                undefined,
                undefined,
                202,
            ),
            parameters: [idParameter, runParameter],
        },
        'get /api/monitor/benchmarks/compare': {
            ...operation(
                'compareBenchmarkRuns',
                'Compare the results of benchmark runs of one test version',
                BenchmarkComparisonSchema,
            ),
            parameters: [
                {
                    name: 'runIds',
                    in: 'query',
                    required: true,
                    schema: { type: 'string' },
                    description: 'Comma separated run ids of the account, at most 12.',
                },
            ],
        },
    }
}
