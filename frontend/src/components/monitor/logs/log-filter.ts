/**
 * Filter of the log view: a text or a pattern, a case option and an optional source. Patterns run on the safe
 * engine, so every filter is bounded in length, size and running time.
 * @module
 */
import type { LogEntry } from './log-entries'
import { LOG_FILTER_MAX_CHARS } from './log-limits'
import { compileSafeRegex } from './safe-regex'

/** How the query is read. */
export type FilterMode = 'text' | 'regex'

/** What the user typed into the filter. */
export interface LogFilterSpec {
    readonly query: string
    readonly mode: FilterMode
    readonly caseSensitive: boolean
    /** Shows only lines of this source. `null` shows every source. */
    readonly source: string | null
}

/** A filter that shows everything. */
export const EMPTY_LOG_FILTER: LogFilterSpec = { query: '', mode: 'text', caseSensitive: false, source: null }

/** A filter ready to judge entries. */
export interface CompiledLogFilter {
    /** Whether the filter hides anything at all. */
    readonly active: boolean
    /** Whether the entry stays in the view. Skipped markers stay unless the source filter excludes them. */
    matches(entry: LogEntry): boolean
}

/** Result of compiling a filter. */
export type FilterCompilation =
    { readonly ok: true; readonly filter: CompiledLogFilter } | { readonly ok: false; readonly message: string }

function textTest(query: string, caseSensitive: boolean): (text: string) => boolean {
    if (query === '') return () => true
    if (caseSensitive) return (text) => text.includes(query)
    const lower = query.toLowerCase()
    return (text) => text.toLowerCase().includes(lower)
}

function sourceAllows(source: string | null, entry: LogEntry): boolean {
    if (source === null) return true
    return entry.source === undefined || entry.source === source
}

/**
 * Compiles a filter.
 * @param spec What the user typed.
 * @returns The compiled filter, or the explanation shown under the filter field when the pattern is refused.
 */
export function compileLogFilter(spec: LogFilterSpec): FilterCompilation {
    if (spec.query.length > LOG_FILTER_MAX_CHARS) {
        return { ok: false, message: `The filter is longer than ${LOG_FILTER_MAX_CHARS} characters.` }
    }
    let test: (text: string) => boolean
    if (spec.mode === 'regex') {
        const compiled = compileSafeRegex(spec.query, { ignoreCase: !spec.caseSensitive })
        if (!compiled.ok) {
            const { message, code, position } = compiled.rejection
            const where = code === 'syntax' ? ` (at character ${position + 1})` : ''
            return { ok: false, message: `${message}${where}.` }
        }
        test = compiled.test
    } else {
        test = textTest(spec.query, spec.caseSensitive)
    }
    const active = spec.query !== '' || spec.source !== null
    return {
        ok: true,
        filter: {
            active,
            matches: (entry) => sourceAllows(spec.source, entry) && (entry.kind === 'skipped' || test(entry.text)),
        },
    }
}
