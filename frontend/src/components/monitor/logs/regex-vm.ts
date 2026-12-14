/**
 * Pike virtual machine that runs a compiled pattern in time proportional to the text length times the program
 * size. It keeps every possible position of the pattern in a set instead of backtracking, so no input can make
 * it run longer, whatever the pattern looks like.
 * @module
 */
import { LINE_TERMINATORS, type AssertionKind, type CharRange } from './regex-ast'
import type { Instruction, Program } from './regex-program'

const UPPER_A = 65
const UPPER_Z = 90
const CASE_OFFSET = 32
const ASCII_LIMIT = 128

function isWordCode(code: number): boolean {
    return (
        (code >= 48 && code <= 57) || (code >= UPPER_A && code <= UPPER_Z) || code === 95 || (code >= 97 && code <= 122)
    )
}

function lowerCode(code: number): number {
    if (code < ASCII_LIMIT) return code >= UPPER_A && code <= UPPER_Z ? code + CASE_OFFSET : code
    const lower = String.fromCharCode(code).toLowerCase()
    return lower.length === 1 ? lower.charCodeAt(0) : code
}

function upperCode(code: number): number {
    const upper = String.fromCharCode(code).toUpperCase()
    return upper.length === 1 ? upper.charCodeAt(0) : code
}

function inRanges(ranges: readonly CharRange[], code: number): boolean {
    for (const [from, to] of ranges) {
        if (code < from) return false
        if (code <= to) return true
    }
    return false
}

function assertionHolds(kind: AssertionKind, text: string, position: number): boolean {
    switch (kind) {
        case 'start':
            return position === 0
        case 'end':
            return position === text.length
        case 'wordBoundary':
        case 'notWordBoundary': {
            const before = position > 0 && isWordCode(text.charCodeAt(position - 1))
            const after = position < text.length && isWordCode(text.charCodeAt(position))
            return (before !== after) === (kind === 'wordBoundary')
        }
        default: {
            const unreachable: never = kind
            throw new Error(`Unknown assertion ${String(unreachable)}`)
        }
    }
}

/** A pattern ready to test lines. */
export type LineMatcher = (text: string) => boolean

/**
 * Prepares a program for repeated matching. The matcher reuses its working memory, so it is not reentrant.
 * @param program Compiled pattern.
 * @param ignoreCase Whether letters match regardless of their case.
 * @returns A function that tells whether the pattern matches anywhere in a text.
 */
export function createMatcher(program: Program, ignoreCase: boolean): LineMatcher {
    const { instructions } = program
    const size = instructions.length
    const marks = new Int32Array(size)
    const stack = new Int32Array(size * 2 + 2)
    let current = new Int32Array(size)
    let upcoming = new Int32Array(size)

    function consumes(instruction: Instruction, code: number): boolean {
        switch (instruction.op) {
            case 'char':
                return ignoreCase ? lowerCode(code) === lowerCode(instruction.code) : code === instruction.code
            case 'any':
                return !LINE_TERMINATORS.includes(code)
            case 'class': {
                const hit =
                    inRanges(instruction.ranges, code) ||
                    (ignoreCase &&
                        (inRanges(instruction.ranges, lowerCode(code)) ||
                            inRanges(instruction.ranges, upperCode(code))))
                return hit !== instruction.negated
            }
            default:
                return false
        }
    }

    function follow(start: number, text: string, position: number, list: Int32Array, listed: number): number {
        const generation = position + 1
        let top = 0
        let count = listed
        stack[top++] = start
        while (top > 0) {
            const pc = stack[--top]
            if (marks[pc] === generation) continue
            marks[pc] = generation
            const instruction = instructions[pc]
            switch (instruction.op) {
                case 'jump':
                    stack[top++] = instruction.target
                    break
                case 'split':
                    stack[top++] = instruction.second
                    stack[top++] = instruction.first
                    break
                case 'assert':
                    if (assertionHolds(instruction.kind, text, position)) stack[top++] = pc + 1
                    break
                case 'match':
                    return -1
                case 'char':
                case 'any':
                case 'class':
                    list[count++] = pc
                    break
                default: {
                    const unreachable: never = instruction
                    throw new Error(`Unknown instruction ${JSON.stringify(unreachable)}`)
                }
            }
        }
        return count
    }

    return (text) => {
        marks.fill(0)
        let currentCount = 0
        for (let position = 0; ; position++) {
            currentCount = follow(0, text, position, current, currentCount)
            if (currentCount < 0) return true
            if (position === text.length) return false
            const code = text.charCodeAt(position)
            let upcomingCount = 0
            for (let index = 0; index < currentCount; index++) {
                const pc = current[index]
                if (!consumes(instructions[pc], code)) continue
                upcomingCount = follow(pc + 1, text, position + 1, upcoming, upcomingCount)
                if (upcomingCount < 0) return true
            }
            const swap = current
            current = upcoming
            upcoming = swap
            currentCount = upcomingCount
        }
    }
}
