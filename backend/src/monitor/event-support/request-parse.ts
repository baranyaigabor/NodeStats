import { BadRequestException } from '@nestjs/common'
import type { z } from 'zod'

/**
 * Validates untrusted request input.
 * @param schema Schema of the input.
 * @param input Query, body or other untrusted value.
 * @throws BadRequestException With the first issue when the input is not valid.
 */
export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid request')
    return result.data
}
