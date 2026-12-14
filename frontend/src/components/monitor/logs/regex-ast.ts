/**
 * Syntax tree of the filter pattern language and the error that rejects a pattern.
 * @module
 */

/** Inclusive range of UTF-16 code units. */
export type CharRange = readonly [number, number]

/** Zero width conditions a pattern may test. */
export type AssertionKind = 'start' | 'end' | 'wordBoundary' | 'notWordBoundary'

/** One node of a parsed pattern. */
export type RegexNode =
    | { readonly type: 'empty' }
    | { readonly type: 'char'; readonly code: number }
    | { readonly type: 'any' }
    | { readonly type: 'class'; readonly ranges: readonly CharRange[]; readonly negated: boolean }
    | { readonly type: 'assert'; readonly kind: AssertionKind }
    | { readonly type: 'concat'; readonly items: readonly RegexNode[] }
    | { readonly type: 'alt'; readonly options: readonly RegexNode[] }
    | { readonly type: 'repeat'; readonly node: RegexNode; readonly min: number; readonly max: number | null }

/**
 * Why a pattern is rejected.
 * - `tooLong`: the pattern is longer than the length cap.
 * - `syntax`: the pattern is malformed.
 * - `unsupported`: the pattern uses a feature the linear time engine does not offer, such as back references.
 * - `tooComplex`: the pattern would compile to more instructions than the budget allows.
 */
export type RejectionCode = 'tooLong' | 'syntax' | 'unsupported' | 'tooComplex'

/** Raised while parsing or compiling a pattern that the filter refuses. */
export class RegexRejectionError extends Error {
    constructor(
        readonly code: RejectionCode,
        message: string,
        readonly position: number,
    ) {
        super(message)
        this.name = 'RegexRejectionError'
    }
}

/** Largest UTF-16 code unit. */
export const MAX_CODE_UNIT = 0xffff

const DIGIT: readonly CharRange[] = [[48, 57]]
const WORD: readonly CharRange[] = [
    [48, 57],
    [65, 90],
    [95, 95],
    [97, 122],
]
const SPACE: readonly CharRange[] = [
    [9, 13],
    [32, 32],
    [160, 160],
    [0x1680, 0x1680],
    [0x2000, 0x200a],
    [0x2028, 0x2029],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
    [0xfeff, 0xfeff],
]

/** Code units of the characters `.` never matches. */
export const LINE_TERMINATORS: readonly number[] = [10, 13, 0x2028, 0x2029]

/**
 * Sorts ranges and merges the ones that touch or overlap.
 * @param ranges Ranges in any order.
 */
export function normalizeRanges(ranges: readonly CharRange[]): CharRange[] {
    const sorted = [...ranges].sort((left, right) => left[0] - right[0])
    const merged: [number, number][] = []
    for (const [from, to] of sorted) {
        const last = merged[merged.length - 1]
        if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
        else merged.push([from, to])
    }
    return merged
}

/**
 * The code units that are not in the ranges.
 * @param ranges Ranges in any order.
 */
export function complementRanges(ranges: readonly CharRange[]): CharRange[] {
    const result: CharRange[] = []
    let next = 0
    for (const [from, to] of normalizeRanges(ranges)) {
        if (from > next) result.push([next, from - 1])
        next = to + 1
    }
    if (next <= MAX_CODE_UNIT) result.push([next, MAX_CODE_UNIT])
    return result
}

/** Ranges and polarity of a class escape such as `\d`, `\W` or `\s`. */
export interface ClassEscape {
    readonly ranges: readonly CharRange[]
    readonly negated: boolean
}

/**
 * Resolves the letter after a backslash to a class escape.
 * @param letter One of `d`, `D`, `w`, `W`, `s`, `S`.
 * @returns The class, or `undefined` when the letter is not a class escape.
 */
export function classEscape(letter: string): ClassEscape | undefined {
    switch (letter) {
        case 'd':
            return { ranges: DIGIT, negated: false }
        case 'D':
            return { ranges: DIGIT, negated: true }
        case 'w':
            return { ranges: WORD, negated: false }
        case 'W':
            return { ranges: WORD, negated: true }
        case 's':
            return { ranges: SPACE, negated: false }
        case 'S':
            return { ranges: SPACE, negated: true }
        default:
            return undefined
    }
}
