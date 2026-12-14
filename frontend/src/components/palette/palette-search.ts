import type { PaletteEntry, PaletteEntryKind } from './palette-types'

/** Score of a query token that equals a whole word of the field. */
export const EXACT_WORD_SCORE = 1000
/** Score of a query token that starts a word of the field. */
export const PREFIX_WORD_SCORE = 800
/** Score of a query token found inside a word of the field. */
export const SUBSTRING_SCORE = 500
/** Base score of a query token matched only as an ordered subsequence of characters. */
export const FUZZY_BASE_SCORE = 200
/** Largest bonus a tight fuzzy match can add to the base score. */
export const FUZZY_MAX_BONUS = 100
/** Bonus deducted for every character that separates the fuzzy matched characters. */
export const FUZZY_SLACK_PENALTY = 12
/** A fuzzy match has to begin at the start of a word and may spread over at most this many times the token length. */
export const MAX_FUZZY_SPAN_FACTOR = 3
/** Tokens shorter than this never match fuzzily, so single letters cannot match everything. */
export const MIN_FUZZY_TOKEN_LENGTH = 2
/** Score deducted per word that precedes the matched word, so earlier words rank higher. */
export const WORD_POSITION_STEP = 2
/** Cap of the word position deduction. */
export const MAX_WORD_POSITION_PENALTY = 8
/** Bonus when the whole query equals the title. */
export const EXACT_TITLE_BONUS = 2000
/** Bonus when the title starts with the whole query. */
export const PREFIX_TITLE_BONUS = 1000
/** Weight of the title field when a token is scored. */
export const TITLE_WEIGHT = 1
/** Weight of the keyword field (aliases, verbs, platform words). */
export const KEYWORD_WEIGHT = 0.9
/** Weight of the subtitle field (node, kind, path). */
export const SUBTITLE_WEIGHT = 0.6
/** Largest number of ranked results the palette renders. The list stays bounded for large fleets. */
export const DEFAULT_RESULT_LIMIT = 50
/** Number of recent entries shown when the query is empty. */
export const RECENT_LIMIT = 5
/** Number of node entries listed when the query is empty. */
export const DEFAULT_NODE_LIMIT = 6
/** Number of view entries listed when the query is empty. */
export const DEFAULT_VIEW_LIMIT = 8

/** Pre-processed text of one searchable field. */
export interface IndexedField {
    readonly text: string
    readonly words: readonly string[]
    readonly compact: string
    /** Offsets in `compact` at which a word begins. Fuzzy matches may only start there. */
    readonly wordStarts: ReadonlySet<number>
}

/** Pre-processed entry. Building it once per catalog keeps every keystroke cheap. */
export interface SearchDocument {
    readonly entry: PaletteEntry
    readonly order: number
    readonly title: IndexedField
    readonly keywords: IndexedField
    readonly subtitle: IndexedField
}

/** Searchable view of a catalog. */
export interface SearchIndex {
    readonly documents: readonly SearchDocument[]
}

/** One ranked match. */
export interface SearchHit {
    readonly entry: PaletteEntry
    readonly score: number
}

/** A titled group of entries shown while the query is empty. */
export interface PaletteSection {
    readonly id: string
    readonly label: string
    readonly entries: readonly PaletteEntry[]
}

const COMBINING_MARKS = /\p{M}/gu
const NON_WORD_CHARACTERS = /[^\p{L}\p{N}]+/u

/**
 * Lower-cases text, removes diacritics and collapses whitespace so `Árvíztűrő` and `arvizturo` compare equal.
 * @param value Raw text.
 * @returns Normalized text.
 */
export function normalizeText(value: string): string {
    return value.normalize('NFKD').replace(COMBINING_MARKS, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Splits normalized text into words. Every character that is not a letter or digit separates words.
 * @param text Normalized text.
 * @returns Non-empty words.
 */
export function splitWords(text: string): string[] {
    return text.split(NON_WORD_CHARACTERS).filter(Boolean)
}

/**
 * Splits a raw query into normalized tokens.
 * @param query Text typed by the user.
 * @returns Tokens that all have to match an entry.
 */
export function tokenizeQuery(query: string): string[] {
    return splitWords(normalizeText(query))
}

/**
 * Pre-processes one field for matching.
 * @param value Raw field text.
 * @returns Normalized text, words, and the separator-free text with its word boundaries used for fuzzy matching.
 */
export function indexField(value: string): IndexedField {
    const text = normalizeText(value)
    const words = splitWords(text)
    let offset = 0
    const wordStarts = new Set<number>()
    for (const word of words) {
        wordStarts.add(offset)
        offset += word.length
    }
    return { text, words, compact: words.join(''), wordStarts }
}

/**
 * Finds the shortest window of `text` that contains `token` as an ordered subsequence.
 * @param token Characters to find in order.
 * @param text Separator-free field text.
 * @param starts Offsets at which the window may begin, for example the word boundaries. Any offset when omitted.
 * @returns Length of the window, or `null` when the characters do not occur in order.
 */
export function shortestSubsequenceSpan(token: string, text: string, starts?: ReadonlySet<number>): number | null {
    let shortest: number | null = null
    for (let start = text.indexOf(token[0]); start !== -1; start = text.indexOf(token[0], start + 1)) {
        if (starts && !starts.has(start)) continue
        let cursor = start
        let matched = 1
        while (matched < token.length) {
            cursor = text.indexOf(token[matched], cursor + 1)
            if (cursor === -1) break
            matched++
        }
        if (matched < token.length) return shortest
        const span = cursor - start + 1
        if (shortest === null || span < shortest) shortest = span
    }
    return shortest
}

function positionPenalty(wordIndex: number): number {
    return Math.min(wordIndex, MAX_WORD_POSITION_PENALTY) * WORD_POSITION_STEP
}

function fuzzyScore(token: string, field: IndexedField): number {
    if (token.length < MIN_FUZZY_TOKEN_LENGTH) return 0
    const span = shortestSubsequenceSpan(token, field.compact, field.wordStarts)
    if (span === null || span > token.length * MAX_FUZZY_SPAN_FACTOR) return 0
    return FUZZY_BASE_SCORE + Math.max(0, FUZZY_MAX_BONUS - (span - token.length) * FUZZY_SLACK_PENALTY)
}

/**
 * Scores one query token against one field.
 * @param token Normalized query token.
 * @param field Indexed field.
 * @returns Zero when the token does not match, otherwise a score ordered exact, prefix, substring, fuzzy.
 */
export function scoreToken(token: string, field: IndexedField): number {
    if (!field.text) return 0
    const exact = field.words.indexOf(token)
    if (exact !== -1) return EXACT_WORD_SCORE - positionPenalty(exact)
    const prefix = field.words.findIndex((word) => word.startsWith(token))
    if (prefix !== -1) return PREFIX_WORD_SCORE - positionPenalty(prefix)
    if (field.text.includes(token)) return SUBSTRING_SCORE
    return fuzzyScore(token, field)
}

function titleBonus(title: IndexedField, queryKey: string): number {
    const titleKey = title.words.join(' ')
    if (titleKey === queryKey) return EXACT_TITLE_BONUS
    return titleKey.startsWith(queryKey) ? PREFIX_TITLE_BONUS : 0
}

function scoreDocument(document: SearchDocument, tokens: readonly string[], queryKey: string): number | null {
    let total = 0
    for (const token of tokens) {
        const best = Math.max(
            scoreToken(token, document.title) * TITLE_WEIGHT,
            scoreToken(token, document.keywords) * KEYWORD_WEIGHT,
            scoreToken(token, document.subtitle) * SUBTITLE_WEIGHT,
        )
        if (best <= 0) return null
        total += best
    }
    return total + titleBonus(document.title, queryKey)
}

/**
 * Builds the searchable index of a catalog.
 * @param entries Catalog entries in their natural order. The order breaks ties between equal scores.
 * @returns Index to pass to {@link searchEntries}.
 */
export function createSearchIndex(entries: readonly PaletteEntry[]): SearchIndex {
    return {
        documents: entries.map((entry, order) => ({
            entry,
            order,
            title: indexField(entry.title),
            keywords: indexField((entry.keywords ?? []).join(' ')),
            subtitle: indexField(entry.subtitle ?? ''),
        })),
    }
}

/**
 * Ranks the catalog for a query. Every token has to match the title, the keywords or the subtitle.
 * Exact words rank before prefixes, prefixes before substrings and substrings before fuzzy matches.
 * Equal scores keep the catalog order, so the result is stable.
 * @param index Index built by {@link createSearchIndex}.
 * @param query Text typed by the user.
 * @param limit Largest number of hits to return.
 * @returns Ranked hits, empty for an empty query.
 */
export function searchEntries(index: SearchIndex, query: string, limit = DEFAULT_RESULT_LIMIT): SearchHit[] {
    const tokens = tokenizeQuery(query)
    if (tokens.length === 0) return []
    const queryKey = tokens.join(' ')
    const hits: { entry: PaletteEntry; score: number; order: number }[] = []
    for (const document of index.documents) {
        const score = scoreDocument(document, tokens, queryKey)
        if (score !== null) hits.push({ entry: document.entry, score, order: document.order })
    }
    hits.sort((a, b) => b.score - a.score || a.order - b.order)
    return hits.slice(0, limit).map(({ entry, score }) => ({ entry, score }))
}

const DEFAULT_SECTIONS: readonly { kind: PaletteEntryKind; id: string; label: string; limit: number }[] = [
    { kind: 'node', id: 'nodes', label: 'Nodes', limit: DEFAULT_NODE_LIMIT },
    { kind: 'view', id: 'views', label: 'Views', limit: DEFAULT_VIEW_LIMIT },
]

/**
 * Builds the sections shown while the query is empty: recent entries first, then nodes and views.
 * Recent entries that no longer exist in the catalog disappear, and no entry appears twice.
 * @param entries Current catalog.
 * @param recentIds Entry ids, most recent first.
 * @returns Non-empty sections.
 */
export function defaultSections(entries: readonly PaletteEntry[], recentIds: readonly string[]): PaletteSection[] {
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const recent = recentIds
        .flatMap((id) => byId.get(id) ?? [])
        .slice(0, RECENT_LIMIT)
        .filter((entry, index, list) => list.indexOf(entry) === index)
    const shown = new Set(recent)
    const sections: PaletteSection[] = [{ id: 'recent', label: 'Recent', entries: recent }]
    for (const { kind, id, label, limit } of DEFAULT_SECTIONS) {
        const members = entries.filter((entry) => entry.kind === kind && !shown.has(entry))
        sections.push({ id, label, entries: members.slice(0, limit) })
    }
    return sections.filter((section) => section.entries.length > 0)
}
