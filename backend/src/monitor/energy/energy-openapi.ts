import {
    AccountEnergySchema,
    EnergyGranularitySchema,
    EnergySourceInputSchema,
    EnergySourceResponseSchema,
    EnergyTariffInputSchema,
    EnergyTariffListSchema,
    EnergyTariffSchema,
    NodeEnergySchema,
} from '@fullstack-starter/shared'
import { z } from 'zod'

/** The documentation of one route as the OpenAPI contract stores it. */
export interface OperationDocument {
    operationId: string
    tags: string[]
    summary: string
    parameters?: object[]
    requestBody?: object
    responses: Record<string, object>
    security?: object[]
}

/** Builds the documentation of one monitoring route. Supplied by the OpenAPI contract so that every route looks alike. */
export type OperationFactory = (
    operationId: string,
    summary: string,
    output: z.ZodType,
    input?: z.ZodType,
    security?: object[],
    status?: number,
) => OperationDocument

const removed = z.object({ ok: z.literal(true) })

function energyQueryParameters(schema: (value: z.ZodType, io: 'input' | 'output') => object): object[] {
    const window = (name: string, description: string) => ({
        name,
        in: 'query',
        required: false,
        schema: { type: 'string', format: 'date-time' },
        description,
    })
    return [
        window(
            'from',
            'Start of the window. Supply from and to together, or neither for the last 30 days (day) or 12 months (month).',
        ),
        window('to', 'End of the window. At most 400 days with day granularity and 1100 days with month granularity.'),
        {
            name: 'granularity',
            in: 'query',
            required: false,
            schema: schema(EnergyGranularitySchema, 'input'),
            description:
                'Length of one period. Days and months are local to the billing time zone of the tariff, or UTC without a tariff.',
        },
    ]
}

/**
 * Documents the energy and tariff routes of the monitoring API.
 * @param operation Factory that documents a monitoring route.
 * @param idParameter Path parameter that carries a UUID.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function energyOperations(
    operation: OperationFactory,
    idParameter: object,
    schema: (value: z.ZodType, io: 'input' | 'output') => object,
): Record<string, OperationDocument> {
    const query = energyQueryParameters(schema)
    return {
        'get /api/monitor/energy/tariffs': operation(
            'listEnergyTariffs',
            'List the electricity tariff periods of your account',
            EnergyTariffListSchema,
        ),
        'post /api/monitor/energy/tariffs': operation(
            'createEnergyTariff',
            'Add an electricity tariff period',
            EnergyTariffSchema,
            EnergyTariffInputSchema,
            undefined,
            201,
        ),
        'put /api/monitor/energy/tariffs/{id}': {
            ...operation(
                'updateEnergyTariff',
                'Replace an electricity tariff period',
                EnergyTariffSchema,
                EnergyTariffInputSchema,
            ),
            parameters: [idParameter],
        },
        'delete /api/monitor/energy/tariffs/{id}': {
            ...operation('deleteEnergyTariff', 'Remove an electricity tariff period', removed),
            parameters: [idParameter],
        },
        'get /api/monitor/energy': {
            ...operation(
                'getAccountEnergy',
                'Read the energy, coverage and cost of all your nodes per billing day or month',
                AccountEnergySchema,
            ),
            parameters: query,
        },
        'get /api/monitor/nodes/{id}/energy': {
            ...operation(
                'getNodeEnergy',
                'Read the energy, coverage and cost of one node per billing day or month',
                NodeEnergySchema,
            ),
            parameters: [idParameter, ...query],
        },
        'put /api/monitor/nodes/{id}/energy/source': {
            ...operation(
                'setNodeEnergySource',
                'Designate the power reading a node is accounted from, or return to the automatic choice',
                EnergySourceResponseSchema,
                EnergySourceInputSchema,
            ),
            parameters: [idParameter],
        },
    }
}
