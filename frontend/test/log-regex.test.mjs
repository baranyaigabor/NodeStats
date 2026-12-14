import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/logs/', import.meta.url)
const { compileSafeRegex } = loadTsModule(new URL('safe-regex.ts', dir))
const limits = loadTsModule(new URL('log-limits.ts', dir))

const compile = (pattern, ignoreCase = false) => {
    const result = compileSafeRegex(pattern, { ignoreCase })
    assert.equal(result.ok, true, `${pattern} should compile: ${result.ok ? '' : result.rejection.message}`)
    return result.test
}
const reject = (pattern) => {
    const result = compileSafeRegex(pattern, { ignoreCase: false })
    assert.equal(result.ok, false, `${pattern} should be rejected`)
    return result.rejection
}

const SAMPLES = [
    '',
    'a',
    'abc',
    'ABC',
    'aaaa',
    'abab',
    'foo bar',
    'foo.bar',
    'error: connection refused',
    '2026-12-14T12:00:00.123Z INFO started',
    'level=warn msg="disk almost full"',
    '{"level":"error","msg":"boom"}',
    'x=1 y=22 z=333',
    'tab\tseparated',
    'line1\nline2',
    'caf\u00e9 \u00c9COLE',
    '  leading and trailing  ',
    'snake_case and kebab-case',
    '192.168.0.1:8080',
    'ab12cd34',
]

const PATTERNS = [
    'a',
    'abc',
    'a.c',
    '^abc',
    'abc$',
    '^$',
    '^a*$',
    'a+',
    'a?b',
    'ab*c',
    '(ab)+',
    '(?:ab){2}',
    'a{2}',
    'a{2,}',
    'a{1,3}b',
    'a|b',
    'foo|bar|baz',
    '(foo|bar) bar',
    '[abc]+',
    '[^abc]+',
    '[a-z]+@?',
    '[0-9]{2,3}',
    '\\d+',
    '\\D+',
    '\\w+',
    '\\W+',
    '\\s+',
    '\\S+',
    '\\bfoo\\b',
    '\\Bar\\b',
    'error|warn',
    'level=(warn|error)',
    '"level":"(error|fatal)"',
    '\\d+\\.\\d+\\.\\d+\\.\\d+',
    '[\\d.]+:\\d+',
    '\\.',
    '\\[|\\]',
    '[-a]',
    '[a-]',
    '[\\w-]+',
    '[\\]]',
    '[\\d\\s]+',
    '[^\\d]+',
    '.*',
    '.+x',
    '(a*)*b',
    '(a|aa)+$',
    '(\\w+\\s?)+$',
    'x{0}y',
    '\\t',
    '\\x41',
    '\\u0041',
    '{',
    'a{',
    'a{,2}',
    '}',
    ']',
]

test('the engine agrees with the native engine on a broad set of patterns', () => {
    for (const pattern of PATTERNS) {
        for (const ignoreCase of [false, true]) {
            const safe = compile(pattern, ignoreCase)
            const native = new RegExp(pattern, ignoreCase ? 'i' : '')
            for (const sample of SAMPLES) {
                assert.equal(
                    safe(sample),
                    native.test(sample),
                    `/${pattern}/${ignoreCase ? 'i' : ''} on ${JSON.stringify(sample)}`,
                )
            }
        }
    }
})

test('the engine agrees with the native engine on random patterns and texts', () => {
    let seed = 20261214
    const random = (limit) => {
        seed = (seed * 1664525 + 1013904223) % 4294967296
        return seed % limit
    }
    const atoms = ['a', 'b', 'c', '.', '[ab]', '[^a]', '\\d', '\\w', ' ', '(a|b)', '(?:ab)', 'ab']
    const quantifiers = ['', '', '*', '+', '?', '{2}', '{1,2}']
    const alphabet = ['a', 'b', 'c', '1', ' ', 'A']
    for (let round = 0; round < 400; round++) {
        let pattern = random(5) === 0 ? '^' : ''
        for (let index = 0, length = 1 + random(4); index < length; index++) {
            pattern += atoms[random(atoms.length)] + quantifiers[random(quantifiers.length)]
        }
        if (random(5) === 0) pattern += '$'
        const ignoreCase = random(2) === 0
        const safe = compile(pattern, ignoreCase)
        const native = new RegExp(pattern, ignoreCase ? 'i' : '')
        for (let count = 0; count < 12; count++) {
            let text = ''
            for (let index = 0, length = random(9); index < length; index++) text += alphabet[random(alphabet.length)]
            assert.equal(
                safe(text),
                native.test(text),
                `/${pattern}/${ignoreCase ? 'i' : ''} on ${JSON.stringify(text)}`,
            )
        }
    }
})

test('case insensitive matching covers classes, negation and non ASCII letters', () => {
    assert.equal(compile('[a-c]+x', true)('ABCX'), true)
    assert.equal(compile('[^a]', true)('A'), false)
    assert.equal(compile('[^a]', true)('b'), true)
    assert.equal(compile('\u00e9cole', true)('\u00c9COLE'), true)
    assert.equal(compile('error', false)('ERROR'), false)
})

test('classically catastrophic patterns finish at once on hostile input', () => {
    const hostile = 'a'.repeat(limits.LOG_DISPLAY_MAX_CHARS - 1) + '!'
    for (const pattern of ['(a+)+$', '(a*)*$', '(a|aa)+$', '(a|a)*$', '(.*a){20}$', '(\\w+\\s?)+$', '^(a+)+b']) {
        const matcher = compile(pattern)
        const started = performance.now()
        matcher(hostile)
        assert.ok(performance.now() - started < 400, `${pattern} must not blow up`)
    }
})

test('the running time grows linearly with the text and the matcher stays correct afterwards', () => {
    const matcher = compile('(a+)+$')
    const short = performance.now()
    matcher('a'.repeat(500) + '!')
    const shortTime = performance.now() - short
    const long = performance.now()
    matcher('a'.repeat(4000) + '!')
    const longTime = performance.now() - long
    assert.ok(longTime < Math.max(shortTime * 40, 80))
    assert.equal(matcher('aaa'), true)
    assert.equal(matcher('aaa!'), false)
})

test('a pattern longer than the cap is rejected', () => {
    const rejection = reject('a'.repeat(limits.LOG_FILTER_MAX_CHARS + 1))
    assert.equal(rejection.code, 'tooLong')
    assert.equal(compileSafeRegex('a'.repeat(limits.LOG_FILTER_MAX_CHARS), { ignoreCase: false }).ok, true)
})

test('features that need backtracking are rejected with a reason', () => {
    assert.equal(reject('(a)\\1').code, 'unsupported')
    assert.equal(reject('(?=a)b').code, 'unsupported')
    assert.equal(reject('(?!a)b').code, 'unsupported')
    assert.equal(reject('(?<=a)b').code, 'unsupported')
    assert.equal(reject('(?<!a)b').code, 'unsupported')
    assert.equal(reject('(?<name>a)').code, 'unsupported')
    assert.equal(reject('\\k<name>').code, 'unsupported')
    assert.equal(reject('\\p{L}').code, 'unsupported')
    assert.match(reject('(a)\\1').message, /Back references/)
})

test('malformed patterns are rejected with a position', () => {
    for (const pattern of [
        '(',
        'a)',
        '[a',
        '*a',
        'a**',
        'a+*',
        '^*',
        '\\',
        'a{3,2}',
        '[z-a]',
        '\\xZZ',
        '\\u12',
        '(?:a',
    ]) {
        const rejection = reject(pattern)
        assert.equal(rejection.code, 'syntax', `${pattern} is malformed`)
        assert.ok(Number.isInteger(rejection.position))
    }
})

test('a pattern that would compile to too many steps is rejected', () => {
    assert.equal(reject('((a{100}){100}){100}').code, 'tooComplex')
    assert.equal(reject('(a{50}){50}').code, 'tooComplex')
    assert.equal(reject('a{101}').code, 'tooComplex')
    assert.equal(reject('a{1,101}').code, 'tooComplex')
    assert.equal(reject('((((((((((((((((((a))))))))))))))))))').code, 'tooComplex')
})

test('empty nested repeats cannot burn time at compile time', () => {
    const started = performance.now()
    const rejection = reject('((((()){100}){100}){100}){100}')
    assert.equal(rejection.code, 'tooComplex')
    assert.ok(performance.now() - started < 400)
})

test('a pattern near the step budget still compiles and matches', () => {
    const matcher = compile('(a{20}){10}b')
    assert.equal(matcher('a'.repeat(200) + 'b'), true)
    assert.equal(matcher('a'.repeat(199) + 'b'), false)
})

test('an empty pattern matches every line', () => {
    assert.equal(compile('')('anything'), true)
    assert.equal(compile('')(''), true)
})
