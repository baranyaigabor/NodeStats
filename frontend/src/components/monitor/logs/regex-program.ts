/**
 * Compiler from the syntax tree to a program of a Pike virtual machine. A counted repeat is expanded into copies,
 * and the program size is capped, so the running time of a match stays proportional to the text length times a
 * bounded number of instructions.
 * @module
 */
import { LOG_FILTER_MAX_INSTRUCTIONS } from './log-limits'
import { RegexRejectionError, type AssertionKind, type CharRange, type RegexNode } from './regex-ast'

/** One instruction of the virtual machine. `split` continues at both targets, `jump` at one. */
export type Instruction =
    | { readonly op: 'char'; readonly code: number }
    | { readonly op: 'any' }
    | { readonly op: 'class'; readonly ranges: readonly CharRange[]; readonly negated: boolean }
    | { readonly op: 'assert'; readonly kind: AssertionKind }
    | { op: 'split'; first: number; second: number }
    | { op: 'jump'; target: number }
    | { readonly op: 'match' }

/** A compiled pattern. */
export interface Program {
    readonly instructions: readonly Instruction[]
}

const COMPILE_WORK_FACTOR = 8

function tooComplex(): RegexRejectionError {
    return new RegexRejectionError(
        'tooComplex',
        `The pattern is too complex, it may compile to at most ${LOG_FILTER_MAX_INSTRUCTIONS} steps`,
        0,
    )
}

class ProgramBuilder {
    readonly instructions: Instruction[] = []
    private visited = 0

    emit(instruction: Instruction): number {
        if (this.instructions.length >= LOG_FILTER_MAX_INSTRUCTIONS) throw tooComplex()
        this.instructions.push(instruction)
        return this.instructions.length - 1
    }

    get next(): number {
        return this.instructions.length
    }

    node(node: RegexNode): void {
        if (++this.visited > LOG_FILTER_MAX_INSTRUCTIONS * COMPILE_WORK_FACTOR) throw tooComplex()
        switch (node.type) {
            case 'empty':
                return
            case 'char':
                this.emit({ op: 'char', code: node.code })
                return
            case 'any':
                this.emit({ op: 'any' })
                return
            case 'class':
                this.emit({ op: 'class', ranges: node.ranges, negated: node.negated })
                return
            case 'assert':
                this.emit({ op: 'assert', kind: node.kind })
                return
            case 'concat':
                node.items.forEach((item) => this.node(item))
                return
            case 'alt':
                this.alternation(node.options)
                return
            case 'repeat':
                this.repeat(node.node, node.min, node.max)
                return
            default: {
                const unreachable: never = node
                throw new Error(`Unknown node ${JSON.stringify(unreachable)}`)
            }
        }
    }

    private alternation(options: readonly RegexNode[]): void {
        const exits: { op: 'jump'; target: number }[] = []
        options.forEach((option, index) => {
            if (index === options.length - 1) {
                this.node(option)
                return
            }
            const split = { op: 'split' as const, first: 0, second: 0 }
            this.emit(split)
            split.first = this.next
            this.node(option)
            const exit = { op: 'jump' as const, target: 0 }
            this.emit(exit)
            exits.push(exit)
            split.second = this.next
        })
        exits.forEach((exit) => {
            exit.target = this.next
        })
    }

    private repeat(node: RegexNode, min: number, max: number | null): void {
        for (let copy = 0; copy < min; copy++) this.node(node)
        if (max === null) {
            this.star(node)
            return
        }
        const optional: { op: 'split'; first: number; second: number }[] = []
        for (let copy = min; copy < max; copy++) {
            const split = { op: 'split' as const, first: 0, second: 0 }
            this.emit(split)
            split.first = this.next
            optional.push(split)
            this.node(node)
        }
        optional.forEach((split) => {
            split.second = this.next
        })
    }

    private star(node: RegexNode): void {
        const split = { op: 'split' as const, first: 0, second: 0 }
        const start = this.emit(split)
        split.first = this.next
        this.node(node)
        this.emit({ op: 'jump', target: start })
        split.second = this.next
    }
}

/**
 * Compiles a syntax tree.
 * @param root Parsed pattern.
 * @throws {RegexRejectionError} With code `tooComplex` when the program would exceed the instruction budget.
 */
export function compileProgram(root: RegexNode): Program {
    const builder = new ProgramBuilder()
    builder.node(root)
    builder.emit({ op: 'match' })
    return { instructions: builder.instructions }
}
