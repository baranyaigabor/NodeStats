import test from 'node:test'
import assert from 'node:assert/strict'
import * as shared from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/logs/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir))

const limits = load('log-limits.ts')
const { sanitizeLogText, detectLevel } = load('log-text.ts')
const { lineFromRecord, skippedFromDropped } = load('log-entries.ts')
const { LogBuffer } = load('log-buffer.ts')
const { compileLogFilter, EMPTY_LOG_FILTER } = load('log-filter.ts')
const messages = load('log-messages.ts')
const exporter = load('log-export.ts')
const windowMath = load('virtual-window.ts')
const { BoundedList } = load('bounded-list.ts')

const TIME = '2026-12-14T12:00:00.000Z'
const record = (sequence, text, source = 'app', extra = {}) => ({ sequence, source, timestamp: TIME, text, ...extra })
const dropped = (sequence, count, reason = 'rateLimit', source) => ({ sequence, count, reason, source })
const clock = () => {
    let tick = 0
    return () => tick++
}
const line = (buffer, sequence, text, source) => lineFromRecord(record(sequence, text, source), buffer.nextKey())

test('sanitizing removes escape sequences, control characters and reordering controls', () => {
    assert.equal(sanitizeLogText('\u001b[31mred\u001b[0m text').text, 'red text')
    assert.equal(sanitizeLogText('\u001b[1;38;5;196mbold\u001b[m').text, 'bold')
    assert.equal(sanitizeLogText('title \u001b]0;window\u0007done').text, 'title done')
    assert.equal(sanitizeLogText('a\u0000b\u0007c\rd\u007fe').text, 'abcde')
    assert.equal(sanitizeLogText('keep\ttab').text, 'keep\ttab')
    assert.equal(sanitizeLogText('safe \u202eevil\u202c \u2066x\u2069').text, 'safe evil x')
    assert.equal(sanitizeLogText('dangling \u001b').text, 'dangling ')
    assert.equal(sanitizeLogText('dangling \u001b[31').text, 'dangling ')
})

test('sanitizing cuts a line to the display limit and says so', () => {
    const exact = sanitizeLogText('x'.repeat(limits.LOG_DISPLAY_MAX_CHARS))
    assert.equal(exact.text.length, limits.LOG_DISPLAY_MAX_CHARS)
    assert.equal(exact.truncated, false)
    const cut = sanitizeLogText('x'.repeat(limits.LOG_DISPLAY_MAX_CHARS + 50))
    assert.equal(cut.text.length, limits.LOG_DISPLAY_MAX_CHARS)
    assert.equal(cut.truncated, true)
    assert.equal(sanitizeLogText('x'.repeat(limits.LOG_DISPLAY_MAX_CHARS) + '\u0007').truncated, false)
})

test('a line the agent shortened stays marked as truncated', () => {
    assert.equal(lineFromRecord(record(1, 'short', 'app', { truncated: true }), 1).truncated, true)
    assert.equal(lineFromRecord(record(1, 'short'), 1).truncated, false)
    assert.equal(lineFromRecord(record(1, 'x'.repeat(5000)), 1).truncated, true)
})

test('levels are read from the first words and not from sentences', () => {
    const cases = [
        ['2026-12-14T12:00:00.123Z ERROR connection refused', 'error'],
        ['[warn] disk almost full', 'warn'],
        ['WARNING: low memory', 'warn'],
        ['level=info msg="started"', 'info'],
        ['{"time":"2026-12-14T12:00:00Z","level":"debug","msg":"x"}', 'debug'],
        ['{"level":"error","msg":"boom"}', 'error'],
        ['error: cannot open file', 'error'],
        ['Fatal exception in thread main', 'error'],
        ['2026-12-14 12:00:00 TRACE entering main', 'trace'],
        ['PANIC: out of memory', 'error'],
        ['no error found in the config', 'unknown'],
        ['request finished with status 200', 'unknown'],
        ['listening on :8080', 'unknown'],
        ['', 'unknown'],
        ['constructor toString __proto__', 'unknown'],
    ]
    for (const [text, level] of cases) assert.equal(detectLevel(text), level, text)
})

test('the buffer keeps the newest entries and counts what it dropped', () => {
    const buffer = new LogBuffer()
    const total = limits.LOG_BUFFER_MAX_ENTRIES + 120
    for (let index = 1; index <= total; index++) buffer.append(line(buffer, index, `line ${index}`))
    buffer.judge(() => 0, Number.POSITIVE_INFINITY)
    const snapshot = buffer.snapshot()
    assert.equal(snapshot.lines, limits.LOG_BUFFER_MAX_ENTRIES)
    assert.equal(snapshot.evicted, 120)
    assert.equal(snapshot.visible.length, limits.LOG_BUFFER_MAX_ENTRIES)
    assert.equal(snapshot.visible[0].text, 'line 121')
    assert.equal(snapshot.visible.at(-1).text, `line ${total}`)
})

test('the snapshot is the same object until the buffer changes', () => {
    const buffer = new LogBuffer()
    const first = buffer.snapshot()
    assert.equal(buffer.snapshot(), first)
    buffer.append(line(buffer, 1, 'one'))
    assert.notEqual(buffer.snapshot(), first)
})

test('pausing holds new lines back and resuming releases them in order', () => {
    const buffer = new LogBuffer()
    buffer.setFilter(compileLogFilter(EMPTY_LOG_FILTER).filter)
    buffer.append(line(buffer, 1, 'before'))
    buffer.pause()
    buffer.append(line(buffer, 2, 'during one'))
    buffer.append(line(buffer, 3, 'during two'))
    buffer.judge(clock())
    let snapshot = buffer.snapshot()
    assert.equal(snapshot.paused, true)
    assert.equal(snapshot.held, 2)
    assert.deepEqual(
        snapshot.visible.map((entry) => entry.text),
        ['before'],
    )
    buffer.resume()
    buffer.judge(clock())
    snapshot = buffer.snapshot()
    assert.equal(snapshot.paused, false)
    assert.equal(snapshot.held, 0)
    assert.deepEqual(
        snapshot.visible.map((entry) => entry.text),
        ['before', 'during one', 'during two'],
    )
})

test('a hold that overflows becomes one skipped marker in front of the newest held lines', () => {
    const buffer = new LogBuffer()
    buffer.pause()
    const total = limits.LOG_PAUSED_MAX_ENTRIES + 300
    for (let index = 1; index <= total; index++) buffer.append(line(buffer, index, `held ${index}`))
    let snapshot = buffer.snapshot()
    assert.equal(snapshot.held, limits.LOG_PAUSED_MAX_ENTRIES)
    assert.equal(snapshot.heldSkipped, 300)
    buffer.resume()
    buffer.judge(() => 0, Number.POSITIVE_INFINITY)
    snapshot = buffer.snapshot()
    const [marker, firstLine] = snapshot.visible
    assert.equal(marker.kind, 'skipped')
    assert.equal(marker.count, 300)
    assert.equal(marker.reason, 'pauseBuffer')
    assert.equal(firstLine.text, 'held 301')
    assert.equal(snapshot.skippedLines, 300)
    assert.equal(messages.describeSkipped(marker), '300 lines skipped · the paused view was full')
})

test('server markers that fall out of a full hold add their count to the paused marker', () => {
    const buffer = new LogBuffer()
    buffer.pause()
    buffer.append(skippedFromDropped(dropped(1, 40), buffer.nextKey()))
    for (let index = 0; index < limits.LOG_PAUSED_MAX_ENTRIES; index++) buffer.append(line(buffer, index + 2, 'x'))
    assert.equal(buffer.snapshot().heldSkipped, 40)
})

test('skipped markers stay in view under a text filter and follow the source filter', () => {
    const buffer = new LogBuffer()
    buffer.append(line(buffer, 1, 'alpha one', 'web'))
    buffer.append(line(buffer, 2, 'beta two', 'db'))
    buffer.append(skippedFromDropped(dropped(3, 5, 'overflow'), buffer.nextKey()))
    buffer.append(skippedFromDropped(dropped(4, 9, 'agent', 'db'), buffer.nextKey()))
    buffer.setFilter(compileLogFilter({ ...EMPTY_LOG_FILTER, query: 'alpha' }).filter)
    buffer.judge(clock())
    assert.deepEqual(
        buffer.snapshot().visible.map((entry) => (entry.kind === 'line' ? entry.text : `skipped ${entry.count}`)),
        ['alpha one', 'skipped 5', 'skipped 9'],
    )
    buffer.setFilter(compileLogFilter({ ...EMPTY_LOG_FILTER, source: 'web' }).filter)
    buffer.judge(clock())
    assert.deepEqual(
        buffer.snapshot().visible.map((entry) => (entry.kind === 'line' ? entry.text : `skipped ${entry.count}`)),
        ['alpha one', 'skipped 5'],
    )
})

test('the filtered list is rebuilt in slices and new lines join the same pass', () => {
    const buffer = new LogBuffer()
    for (let index = 1; index <= 1000; index++) buffer.append(line(buffer, index, index % 2 ? 'odd' : 'even'))
    buffer.setFilter(compileLogFilter({ ...EMPTY_LOG_FILTER, query: 'odd' }).filter)
    let calls = 0
    let ticks = 0
    const now = () => (ticks += 5)
    let settled = false
    while (!settled) {
        settled = buffer.judge(now, 10)
        calls++
        if (!settled) {
            assert.equal(buffer.snapshot().filtering, true)
            if (calls === 3) buffer.append(line(buffer, 1001, 'odd late'))
        }
        assert.ok(calls < 400)
    }
    assert.ok(calls > 3, 'the work is split into several slices')
    const snapshot = buffer.snapshot()
    assert.equal(snapshot.filtering, false)
    assert.equal(snapshot.visible.length, 501)
    assert.equal(snapshot.visible.at(-1).text, 'odd late')
})

test('eviction keeps the filtered list consistent', () => {
    const buffer = new LogBuffer()
    buffer.setFilter(compileLogFilter({ ...EMPTY_LOG_FILTER, query: 'keep' }).filter)
    for (let index = 1; index <= limits.LOG_BUFFER_MAX_ENTRIES + 10; index++) {
        buffer.append(line(buffer, index, index % 10 === 0 ? `keep ${index}` : `drop ${index}`))
        if (index % 500 === 0) buffer.judge(() => 0, Number.POSITIVE_INFINITY)
    }
    buffer.judge(() => 0, Number.POSITIVE_INFINITY)
    const visible = buffer.snapshot().visible
    assert.equal(visible[0].text, 'keep 20')
    assert.equal(visible.at(-1).text, `keep ${limits.LOG_BUFFER_MAX_ENTRIES + 10}`)
    assert.ok(visible.every((entry) => entry.text.startsWith('keep')))
})

test('the buffer lists the sources it saw, bounded, and clearing resets everything', () => {
    const buffer = new LogBuffer()
    for (let index = 0; index < limits.LOG_MAX_SOURCES + 10; index++) {
        buffer.append(line(buffer, index + 1, 'x', `source-${String(index).padStart(2, '0')}`))
    }
    assert.equal(buffer.snapshot().sources.length, limits.LOG_MAX_SOURCES)
    buffer.pause()
    buffer.append(line(buffer, 99, 'held'))
    buffer.clear()
    const snapshot = buffer.snapshot()
    assert.equal(snapshot.lines, 0)
    assert.equal(snapshot.held, 0)
    assert.equal(snapshot.heldSkipped, 0)
    assert.equal(snapshot.sources.length, 0)
    assert.equal(snapshot.paused, true)
})

test('the text filter is plain, bounded and honors the case option', () => {
    const buffer = new LogBuffer()
    const entry = line(buffer, 1, 'Connection Refused (a.b)')
    const make = (spec) => compileLogFilter({ ...EMPTY_LOG_FILTER, ...spec })
    assert.equal(make({}).filter.active, false)
    assert.equal(make({ query: 'refused' }).filter.matches(entry), true)
    assert.equal(make({ query: 'refused', caseSensitive: true }).filter.matches(entry), false)
    assert.equal(make({ query: '(a.b)' }).filter.matches(entry), true)
    assert.equal(make({ query: 'a+b' }).filter.matches(entry), false)
    const tooLong = make({ query: 'x'.repeat(limits.LOG_FILTER_MAX_CHARS + 1) })
    assert.equal(tooLong.ok, false)
    assert.match(tooLong.message, /longer than 200 characters/)
})

test('the pattern filter runs on the safe engine and explains a refusal', () => {
    const buffer = new LogBuffer()
    const entry = line(buffer, 1, 'status=503 upstream timeout')
    const make = (query, caseSensitive = false) =>
        compileLogFilter({ ...EMPTY_LOG_FILTER, mode: 'regex', query, caseSensitive })
    assert.equal(make('status=5\\d\\d').filter.matches(entry), true)
    assert.equal(make('STATUS=5', false).filter.matches(entry), true)
    assert.equal(make('STATUS=5', true).filter.matches(entry), false)
    const started = performance.now()
    const hostile = line(buffer, 2, 'a'.repeat(4000) + '!')
    assert.equal(make('(a+)+$').filter.matches(hostile), false)
    assert.ok(performance.now() - started < 400)
    assert.match(make('(a)\\1').message, /Back references are not supported/)
    assert.match(make('(unclosed').message, /at character/)
    assert.match(make('a{101}').message, /limited to 100/)
})

test('every way a stream can end has a message that names what to do', () => {
    const reasons = [
        ...shared.AgentLogEndReasonSchema.options,
        ...shared.ServerLogEndReasonSchema.options,
        'slowConsumer',
        'gone',
        'stopped',
    ]
    for (const reason of reasons) {
        const notice = messages.describeEnd({ reason })
        assert.ok(notice.title.length > 0 && notice.detail.length > 0, reason)
        assert.ok(['info', 'warn', 'danger'].includes(notice.tone), reason)
        assert.equal(typeof notice.canStartAgain, 'boolean')
    }
    assert.equal(messages.describeEnd({ reason: 'windowEnded' }).title, 'The log window ended')
    assert.equal(messages.describeEnd({ reason: 'permissionRevoked' }).tone, 'danger')
    assert.equal(messages.describeEnd({ reason: 'credentialRevoked' }).canStartAgain, false)
    assert.match(messages.describeEnd({ reason: 'error', message: 'engine \u001b[31mdown' }).detail, /\(engine down\)/)
})

test('refusals are explained for denied, offline, old and busy hosts', () => {
    const describe = (code, status = 409, message = 'server text') =>
        messages.describeFailure({ code, status, message })
    assert.equal(describe('AGENT_OFFLINE').title, 'The agent is offline')
    assert.equal(describe('LOG_STREAM_UNSUPPORTED').title, 'The agent is too old for live logs')
    assert.match(describe('LOG_STREAM_UNSUPPORTED').detail, /Update the agent/)
    assert.equal(describe('CAPABILITY_MISSING', 403).title, 'Log access is not available')
    assert.match(describe('CAPABILITY_MISSING', 403).detail, /policy/)
    assert.match(describe('CAPABILITY_STALE', 403).detail, /not confirmed/)
    assert.equal(describe('LOG_STREAM_LIMIT', 429).title, 'Too many log streams are open')
    assert.equal(describe('TARGET_UNAVAILABLE').title, 'This workload cannot be streamed')
    assert.equal(describe('UNAUTHENTICATED', 401).canStartAgain, false)
    assert.equal(describe('CONNECTION_LOST', undefined).title, 'The connection was lost')
    assert.equal(describe('SOMETHING_ELSE', 404).title, 'The host or workload was not found')
    assert.match(describe('SOMETHING_ELSE', 500, 'boom').detail, /\(boom\)/)
})

test('skipped markers read as a count and a reason', () => {
    const marker = (count, reason, source) => ({ kind: 'skipped', key: 1, sequence: 1, count, reason, source })
    assert.equal(messages.describeSkipped(marker(1, 'agent')), '1 line skipped · the agent skipped them')
    assert.equal(
        messages.describeSkipped(marker(42, 'rateLimit', 'web')),
        '42 lines skipped from web · the log was faster than the line limit',
    )
    for (const reason of [...shared.LogDropReasonSchema.options, 'pauseBuffer']) {
        assert.match(messages.describeSkipped(marker(2, reason)), /^2 lines skipped · /)
    }
})

test('export formats lines and markers, keeps the newest within the limit and names the file safely', () => {
    const buffer = new LogBuffer()
    const entries = [
        line(buffer, 1, 'first', 'web'),
        skippedFromDropped(dropped(2, 3, 'overflow'), buffer.nextKey()),
        line(buffer, 3, 'third', 'db'),
    ]
    assert.equal(
        exporter.formatEntries(entries),
        [`${TIME} [web] first`, '-- 3 lines skipped · the server buffer overflowed --', `${TIME} [db] third`].join(
            '\n',
        ),
    )
    assert.equal(exporter.formatEntries(entries, 1), `${TIME} [db] third`)
    assert.equal(exporter.formatEntries([]), '')
    const at = new Date('2026-12-14T12:34:56.789Z')
    assert.equal(exporter.exportFileName('My App / web-1', at), 'logs-my-app-web-1-20261214-123456.txt')
    assert.equal(exporter.exportFileName('../../etc/passwd', at), 'logs-etc-passwd-20261214-123456.txt')
    assert.equal(exporter.exportFileName('???', at), 'logs-workload-20261214-123456.txt')
})

test('the virtual window covers the viewport with an overscan and stays inside the list', () => {
    const input = { count: 10_000, rowHeight: 20, scrollTop: 2_000, viewportHeight: 400, overscan: 5 }
    assert.deepEqual(windowMath.visibleWindow(input), { start: 95, end: 125, offset: 1_900, totalHeight: 200_000 })
    assert.deepEqual(windowMath.visibleWindow({ ...input, scrollTop: 0 }), {
        start: 0,
        end: 25,
        offset: 0,
        totalHeight: 200_000,
    })
    assert.deepEqual(windowMath.visibleWindow({ ...input, scrollTop: 999_999 }), {
        start: 10_000,
        end: 10_000,
        offset: 200_000,
        totalHeight: 200_000,
    })
    assert.deepEqual(windowMath.visibleWindow({ ...input, count: 0 }), { start: 0, end: 0, offset: 0, totalHeight: 0 })
    assert.equal(windowMath.isAtEnd({ scrollTop: 600, viewportHeight: 400, scrollHeight: 1_000 }, 24), true)
    assert.equal(windowMath.isAtEnd({ scrollTop: 570, viewportHeight: 400, scrollHeight: 1_000 }, 24), false)
})

test('the bounded list drops the oldest item and compacts its storage', () => {
    const list = new BoundedList(3)
    assert.equal(list.push(1), undefined)
    list.push(2)
    list.push(3)
    assert.equal(list.push(4), 1)
    assert.deepEqual(list.toArray(), [2, 3, 4])
    assert.equal(list.first, 2)
    assert.equal(list.last, 4)
    assert.equal(list.at(1), 3)
    assert.equal(list.at(3), undefined)
    const long = new BoundedList(10)
    for (let index = 0; index < 50_000; index++) long.push(index)
    assert.equal(long.length, 10)
    assert.deepEqual(long.toArray(), [49_990, 49_991, 49_992, 49_993, 49_994, 49_995, 49_996, 49_997, 49_998, 49_999])
    long.clear()
    assert.equal(long.length, 0)
    assert.equal(long.first, undefined)
})
