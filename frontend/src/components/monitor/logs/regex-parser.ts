/**
 * Parser of the filter pattern language, a subset of JavaScript regular expressions that a linear time engine
 * can run: literals, `.`, classes, `^`, `$`, `\b`, `\B`, groups, alternation and the quantifiers `*`, `+`, `?`,
 * `{n}`, `{n,}` and `{n,m}`. Back references, look around, named groups and Unicode property escapes are rejected.
 * @module
 */
import { LOG_FILTER_MAX_DEPTH, LOG_FILTER_MAX_REPEAT } from './log-limits'
import {
    classEscape,
    complementRanges,
    normalizeRanges,
    RegexRejectionError,
    type CharRange,
    type RegexNode,
} from './regex-ast'

const HEX_PATTERN = /^[0-9a-fA-F]+$/
const CONTROL_ESCAPES: Readonly<Record<string, number>> = { t: 9, n: 10, v: 11, f: 12, r: 13, '0': 0 }
const QUANTIFIER_START = '*+?'

interface Quantifier {
    readonly min: number
    readonly max: number | null
    readonly end: number
}

class PatternParser {
    private position = 0
    private depth = 0

    constructor(private readonly source: string) {}

    parse(): RegexNode {
        const node = this.alternation()
        if (this.position < this.source.length) this.fail('syntax', 'Unmatched ")"')
        return node
    }

    private fail(code: 'syntax' | 'unsupported' | 'tooComplex', message: string): never {
        throw new RegexRejectionError(code, message, this.position)
    }

    private peek(): string | undefined {
        return this.source[this.position]
    }

    private alternation(): RegexNode {
        const options: RegexNode[] = [this.sequence()]
        while (this.peek() === '|') {
            this.position++
            options.push(this.sequence())
        }
        return options.length === 1 ? options[0] : { type: 'alt', options }
    }

    private sequence(): RegexNode {
        const items: RegexNode[] = []
        while (this.position < this.source.length && this.peek() !== '|' && this.peek() !== ')') {
            items.push(this.term())
        }
        if (items.length === 0) return { type: 'empty' }
        return items.length === 1 ? items[0] : { type: 'concat', items }
    }

    private term(): RegexNode {
        const atom = this.atom()
        const quantifier = this.quantifier()
        if (!quantifier) return atom
        if (atom.type === 'assert') this.fail('syntax', 'Nothing to repeat')
        this.position = quantifier.end
        if (this.peek() === '?') this.position++
        const next = this.peek()
        if (next !== undefined && QUANTIFIER_START.includes(next)) this.fail('syntax', 'Nothing to repeat')
        return { type: 'repeat', node: atom, min: quantifier.min, max: quantifier.max }
    }

    private quantifier(): Quantifier | undefined {
        const symbol = this.peek()
        const end = this.position + 1
        if (symbol === '*') return { min: 0, max: null, end }
        if (symbol === '+') return { min: 1, max: null, end }
        if (symbol === '?') return { min: 0, max: 1, end }
        return symbol === '{' ? this.counted() : undefined
    }

    private counted(): Quantifier | undefined {
        const match = /^\{(\d{1,6})(?:(,)(\d{0,6}))?\}/.exec(this.source.slice(this.position, this.position + 16))
        if (!match) return undefined
        const min = Number(match[1])
        const max = match[2] === undefined ? min : match[3] === '' ? null : Number(match[3])
        if (min > LOG_FILTER_MAX_REPEAT || (max !== null && max > LOG_FILTER_MAX_REPEAT)) {
            this.fail('tooComplex', `A repeat count is limited to ${LOG_FILTER_MAX_REPEAT}`)
        }
        if (max !== null && max < min) this.fail('syntax', 'The numbers in {} are out of order')
        return { min, max, end: this.position + match[0].length }
    }

    private atom(): RegexNode {
        const symbol = this.source[this.position]
        switch (symbol) {
            case '(':
                return this.group()
            case '[':
                return this.characterClass()
            case '.':
                this.position++
                return { type: 'any' }
            case '^':
                this.position++
                return { type: 'assert', kind: 'start' }
            case '$':
                this.position++
                return { type: 'assert', kind: 'end' }
            case '\\':
                return this.escape()
            case '*':
            case '+':
            case '?':
                return this.fail('syntax', 'Nothing to repeat')
            case '{':
                if (this.counted()) this.fail('syntax', 'Nothing to repeat')
                this.position++
                return { type: 'char', code: 123 }
            default:
                this.position++
                return { type: 'char', code: symbol.charCodeAt(0) }
        }
    }

    private group(): RegexNode {
        this.position++
        if (this.peek() === '?') this.groupModifier()
        if (++this.depth > LOG_FILTER_MAX_DEPTH) this.fail('tooComplex', 'The groups are nested too deeply')
        const inner = this.alternation()
        if (this.peek() !== ')') this.fail('syntax', 'Unterminated group')
        this.position++
        this.depth--
        return inner
    }

    private groupModifier(): void {
        const kind = this.source.slice(this.position, this.position + 3)
        if (kind.startsWith('?:')) {
            this.position += 2
            return
        }
        const lookaround = kind.startsWith('?=') || kind.startsWith('?!') || kind === '?<=' || kind === '?<!'
        this.fail('unsupported', lookaround ? 'Look around is not supported' : 'This group syntax is not supported')
    }

    private escape(): RegexNode {
        this.position++
        const letter = this.peek()
        if (letter === undefined) return this.fail('syntax', 'A pattern cannot end with a backslash')
        if (letter === 'b' || letter === 'B') {
            this.position++
            return { type: 'assert', kind: letter === 'b' ? 'wordBoundary' : 'notWordBoundary' }
        }
        const set = classEscape(letter)
        if (set) {
            this.position++
            return { type: 'class', ranges: set.ranges, negated: set.negated }
        }
        return { type: 'char', code: this.escapedCode() }
    }

    private escapedCode(): number {
        const letter = this.source[this.position]
        if (letter >= '1' && letter <= '9') this.fail('unsupported', 'Back references are not supported')
        if (letter === 'k') this.fail('unsupported', 'Named back references are not supported')
        if (letter === 'p' || letter === 'P') this.fail('unsupported', 'Unicode property escapes are not supported')
        if (letter === 'c') this.fail('unsupported', 'Control escapes are not supported')
        this.position++
        if (letter in CONTROL_ESCAPES) return CONTROL_ESCAPES[letter]
        if (letter === 'x') return this.hexadecimal(2)
        if (letter === 'u') return this.hexadecimal(4)
        return letter.charCodeAt(0)
    }

    private hexadecimal(length: number): number {
        const digits = this.source.slice(this.position, this.position + length)
        if (digits.length !== length || !HEX_PATTERN.test(digits)) this.fail('syntax', 'Invalid hexadecimal escape')
        this.position += length
        return parseInt(digits, 16)
    }

    private characterClass(): RegexNode {
        this.position++
        const negated = this.peek() === '^'
        if (negated) this.position++
        const ranges: CharRange[] = []
        while (this.peek() !== ']') {
            if (this.position >= this.source.length) this.fail('syntax', 'Unterminated character class')
            this.classItem(ranges)
        }
        this.position++
        return { type: 'class', ranges: normalizeRanges(ranges), negated }
    }

    private classItem(ranges: CharRange[]): void {
        const first = this.classAtom()
        if (typeof first !== 'number') {
            ranges.push(...first)
            return
        }
        const isRange =
            this.peek() === '-' && this.source[this.position + 1] !== ']' && this.position + 1 < this.source.length
        if (!isRange) {
            ranges.push([first, first])
            return
        }
        this.position++
        const last = this.classAtom()
        if (typeof last !== 'number') {
            ranges.push([first, first], [45, 45], ...last)
            return
        }
        if (last < first) this.fail('syntax', 'The range in the character class is out of order')
        ranges.push([first, last])
    }

    private classAtom(): number | readonly CharRange[] {
        const symbol = this.source[this.position]
        if (symbol !== '\\') {
            this.position++
            return symbol.charCodeAt(0)
        }
        this.position++
        const letter = this.peek()
        if (letter === undefined) return this.fail('syntax', 'A pattern cannot end with a backslash')
        const set = classEscape(letter)
        if (set) {
            this.position++
            return set.negated ? complementRanges(set.ranges) : set.ranges
        }
        if (letter === 'b') {
            this.position++
            return 8
        }
        return this.escapedCode()
    }
}

/**
 * Parses a filter pattern.
 * @param source The pattern, already checked against the length cap.
 * @throws {RegexRejectionError} When the pattern is malformed or uses a feature the engine does not offer.
 */
export function parsePattern(source: string): RegexNode {
    return new PatternParser(source).parse()
}
