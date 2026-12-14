import type { z } from 'zod'
export type { OperationDocument, OperationFactory } from '../energy/energy-openapi.js'

/** Converts a zod schema to OpenAPI JSON schema. Supplied by the OpenAPI contract. */
export type SchemaConverter = (value: z.ZodType, io: 'input' | 'output') => object

type JsonObjectSchema = { properties?: Record<string, object>; required?: string[] }

/**
 * Describes the query parameters of a route from the zod object that validates them.
 * @param query Object schema of the query.
 * @param schema Converts a zod schema to OpenAPI JSON schema.
 */
export function queryParameters(query: z.ZodObject, schema: SchemaConverter): object[] {
    const json = schema(query, 'input') as JsonObjectSchema
    return Object.entries(json.properties ?? {}).map(([name, parameter]) => ({
        name,
        in: 'query',
        required: json.required?.includes(name) ?? false,
        schema: parameter,
    }))
}

/**
 * Describes a path parameter that carries a UUID.
 * @param idParameter The generic UUID path parameter of the contract.
 * @param name Name of the parameter in the path.
 * @param description What the identifier names.
 */
export function pathParameter(idParameter: object, name: string, description: string): object {
    return { ...idParameter, name, description }
}
