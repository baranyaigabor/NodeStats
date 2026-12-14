/**
 * Entry point of the safe pattern engine of the log filter. A pattern is parsed, compiled to a bounded program and
 * run by a virtual machine that never backtracks, so a hostile pattern can neither hang the page nor use unbounded
 * memory. Patterns that need back tracking features are rejected with an explanation.
 * @module
 */
import { LOG_FILTER_MAX_CHARS } from './log-limits'
import { RegexRejectionError, type RejectionCode } from './regex-ast'
import { parsePattern } from './regex-parser'
import { compileProgram } from './regex-program'
import { createMatcher, type LineMatcher } from './regex-vm'

/** Why a pattern was refused and where in the pattern the problem is. */
export interface RegexRejection {
    readonly code: RejectionCode
    readonly message: string
    readonly position: number
}

/** Result of compiling a pattern. */
export type SafeRegexResult =
    | { readonly ok: true; readonly test: LineMatcher; readonly instructions: number }
    | { readonly ok: false; readonly rejection: RegexRejection }

/** Options of {@link compileSafeRegex}. */
export interface SafeRegexOptions {
    /** Whether letters match regardless of their case. */
    readonly ignoreCase: boolean
}

/**
 * Compiles a filter pattern for the linear time engine.
 * @param pattern The pattern, at most {@link LOG_FILTER_MAX_CHARS} characters.
 * @param options Matching options.
 * @returns A matcher that tells whether the pattern occurs in a line, or the reason the pattern is refused.
 */
export function compileSafeRegex(pattern: string, options: SafeRegexOptions): SafeRegexResult {
    if (pattern.length > LOG_FILTER_MAX_CHARS) {
        return {
            ok: false,
            rejection: {
                code: 'tooLong',
                message: `The pattern is longer than ${LOG_FILTER_MAX_CHARS} characters`,
                position: LOG_FILTER_MAX_CHARS,
            },
        }
    }
    try {
        const program = compileProgram(parsePattern(pattern))
        return {
            ok: true,
            test: createMatcher(program, options.ignoreCase),
            instructions: program.instructions.length,
        }
    } catch (error) {
        if (error instanceof RegexRejectionError) {
            return { ok: false, rejection: { code: error.code, message: error.message, position: error.position } }
        }
        throw error
    }
}
