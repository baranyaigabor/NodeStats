/**
 * Tolerant readers for the lists an agent or the server reports. A list entry that does not match its schema is
 * counted and skipped, so one malformed entry never hides the others and a newer vocabulary never blanks a panel.
 * @module
 */
import type { z } from 'zod'

/**
 * Marks an optional field whose value is dropped, instead of failing the whole object, when it does not parse.
 * @param schema Schema of the field.
 */
export const lenient = <Schema extends z.ZodType>(schema: Schema) => schema.optional().catch(undefined)

/** The entries of a list that parsed and how many did not. */
export interface ParsedEntries<Entry> {
    readonly entries: Entry[]
    /** Entries that did not match the schema. They are never shown as zero or as gone. */
    readonly skipped: number
}

/**
 * Parses every entry of a list on its own.
 * @param schema Schema of one entry.
 * @param items The raw list, or `undefined` when the report carries none.
 */
export function parseEntries<Entry>(
    schema: z.ZodType<Entry>,
    items: readonly unknown[] | undefined,
): ParsedEntries<Entry> {
    const entries: Entry[] = []
    let skipped = 0
    for (const item of items ?? []) {
        const parsed = schema.safeParse(item)
        if (parsed.success) entries.push(parsed.data)
        else skipped += 1
    }
    return { entries, skipped }
}
