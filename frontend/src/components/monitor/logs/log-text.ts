/**
 * Text handling of log lines: removal of escape sequences and control characters, and detection of the log level.
 * @module
 */
import { LOG_DISPLAY_MAX_CHARS } from './log-limits'

/** Severity of a line, or `unknown` when the line carries none. */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'unknown'

/** A sanitized line and whether it was cut. */
export interface SanitizedText {
    readonly text: string
    readonly truncated: boolean
}

const ESCAPE = 27
const BELL = 7
const TAB = 9
const DELETE = 127
const CSI_FINAL_FIRST = 0x40
const CSI_FINAL_LAST = 0x7e
const BIDI_CONTROLS_FIRST = 0x202a
const BIDI_CONTROLS_LAST = 0x202e
const BIDI_ISOLATES_FIRST = 0x2066
const BIDI_ISOLATES_LAST = 0x2069
const LEVEL_PREFIX_CHARS = 120
const LEVEL_MAX_WORDS = 4
const LEVEL_OPENERS = '[="\'('

const LEVEL_WORDS: ReadonlyMap<string, LogLevel> = new Map<string, LogLevel>([
    ['error', 'error'],
    ['err', 'error'],
    ['fatal', 'error'],
    ['panic', 'error'],
    ['crit', 'error'],
    ['critical', 'error'],
    ['severe', 'error'],
    ['warn', 'warn'],
    ['warning', 'warn'],
    ['info', 'info'],
    ['notice', 'info'],
    ['debug', 'debug'],
    ['dbg', 'debug'],
    ['trace', 'trace'],
    ['verbose', 'trace'],
])

function skipEscape(text: string, from: number): number {
    const kind = text[from + 1]
    if (kind === '[') {
        let index = from + 2
        while (index < text.length) {
            const code = text.charCodeAt(index++)
            if (code >= CSI_FINAL_FIRST && code <= CSI_FINAL_LAST) break
        }
        return index
    }
    if (kind === ']') {
        let index = from + 2
        while (index < text.length) {
            const code = text.charCodeAt(index)
            if (code === BELL) return index + 1
            if (code === ESCAPE) return text[index + 1] === '\\' ? index + 2 : index
            index++
        }
        return index
    }
    return Math.min(text.length, from + 2)
}

function isDroppedCode(code: number): boolean {
    return (
        (code < 32 && code !== TAB) ||
        code === DELETE ||
        (code >= BIDI_CONTROLS_FIRST && code <= BIDI_CONTROLS_LAST) ||
        (code >= BIDI_ISOLATES_FIRST && code <= BIDI_ISOLATES_LAST)
    )
}

/**
 * Prepares a line for display and export. It removes ANSI escape sequences, control characters and the Unicode
 * controls that reorder text, keeps tabs, and cuts the result to {@link LOG_DISPLAY_MAX_CHARS} characters.
 * @param raw The text as the agent sent it.
 */
export function sanitizeLogText(raw: string): SanitizedText {
    let result = ''
    let index = 0
    while (index < raw.length) {
        const code = raw.charCodeAt(index)
        if (code === ESCAPE) {
            index = skipEscape(raw, index)
            continue
        }
        if (!isDroppedCode(code)) {
            if (result.length >= LOG_DISPLAY_MAX_CHARS) return { text: result, truncated: true }
            result += raw[index]
        }
        index++
    }
    return { text: result, truncated: false }
}

function isWordCode(code: number): boolean {
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

interface PrefixWord {
    readonly text: string
    readonly start: number
}

function wordsOf(prefix: string): PrefixWord[] {
    const words: PrefixWord[] = []
    let start = -1
    for (let index = 0; index <= prefix.length; index++) {
        const inside = index < prefix.length && isWordCode(prefix.charCodeAt(index))
        if (inside && start < 0) start = index
        if (!inside && start >= 0) {
            words.push({ text: prefix.slice(start, index), start })
            start = -1
        }
    }
    return words
}

function startsWithDigit(word: string): boolean {
    return word.charCodeAt(0) >= 48 && word.charCodeAt(0) <= 57
}

function standsForLevel(prefix: string, word: PrefixWord, position: number): boolean {
    if (position === 0 || word.text === word.text.toUpperCase()) return true
    return LEVEL_OPENERS.includes(prefix[word.start - 1])
}

/**
 * Reads the severity of a line from its first words. It understands `ERROR`, `[warn]`, `level=info` and the
 * `"level":"debug"` of JSON lines, skips the words of a time stamp, and ignores a level word that only appears
 * inside a sentence, such as "no error found".
 * @param text A sanitized line.
 * @returns The level, or `unknown` when none of the first words names one.
 */
export function detectLevel(text: string): LogLevel {
    const prefix = text.slice(0, LEVEL_PREFIX_CHARS)
    const words = wordsOf(prefix)
        .filter(({ text: word }) => !startsWithDigit(word))
        .slice(0, LEVEL_MAX_WORDS)
    for (const [position, word] of words.entries()) {
        const level = LEVEL_WORDS.get(word.text.toLowerCase())
        if (level && standsForLevel(prefix, word, position)) return level
    }
    return 'unknown'
}
