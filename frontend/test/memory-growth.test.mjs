import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'

const MIB = 1024 ** 2
const Fragment = Symbol('Fragment')
const SRC = fileURLToPath(new URL('../src/', import.meta.url))

const plain = (value) => JSON.parse(JSON.stringify(value))

function jsx(type, props = {}, key) {
    return { type, props, key }
}

function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') return renderTree(node.type(node.props))
        return {
            ...node,
            props:
                node.props?.children !== undefined
                    ? { ...node.props, children: renderTree(node.props.children) }
                    : node.props,
        }
    }
    return node
}

function findElements(node, predicate, results = []) {
    if (node == null || typeof node !== 'object') return results
    if (Array.isArray(node)) {
        for (const item of node) findElements(item, predicate, results)
        return results
    }
    if (predicate(node)) results.push(node)
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, results)
    return results
}

function textContent(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textContent).join('')
    if (typeof node === 'object' && node.props?.children !== undefined) return textContent(node.props.children)
    return ''
}

const named = (prefix) =>
    new Proxy(
        { __esModule: true },
        {
            get(target, prop) {
                if (prop in target) return target[prop]
                const Component = (props) => jsx(prefix + '.' + String(prop), props)
                Component.displayName = prefix + '.' + String(prop)
                return Component
            },
        },
    )

function locate(base) {
    const file = ['', '.ts', '.tsx'].map((extension) => base + extension).find((path) => existsSync(path))
    if (!file) throw new Error('Missing ' + base)
    return file
}

function loader(overrides = {}, globals = {}) {
    const cache = new Map()
    function load(path) {
        if (cache.has(path)) return cache.get(path)
        const source = readFileSync(path, 'utf8')
        const { outputText } = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                jsx: ts.JsxEmit.ReactJSX,
            },
        })
        const exports = {}
        cache.set(path, exports)
        vm.runInNewContext(outputText, {
            exports,
            Intl,
            Date,
            Math,
            Number,
            console,
            setInterval,
            clearInterval,
            ...globals,
            require: (specifier) => {
                if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment }
                if (specifier in overrides) return overrides[specifier]
                if (specifier === '@fullstack-starter/shared') return shared
                if (specifier.startsWith('./')) return load(locate(resolve(dirname(path), specifier)))
                throw new Error('Unexpected dependency: ' + specifier)
            },
        })
        return exports
    }
    return (relative) => {
        return load(locate(resolve(SRC, relative)))
    }
}

const ANOMALY = 'components/monitor/anomaly/'
const nodeId = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const workloadId = 'workload.docker.0123456789ab'

function suspect(overrides = {}) {
    const start = Date.parse('2026-01-01T06:00:00Z')
    return {
        nodeId,
        nodeName: 'Build server',
        subject: { kind: 'workload', id: workloadId, name: 'api' },
        fit: {
            growthBytesPerHour: 120 * MIB,
            windowSeconds: 21_600,
            rSquared: 0.987,
            samples: 361,
            coverage: 1,
            latestBytes: 1300 * MIB,
            from: '2026-01-01T06:00:00.000Z',
            to: '2026-01-01T12:00:00.000Z',
        },
        trend: [0, 1, 2, 3].map((hour) => ({
            at: new Date(start + hour * 3_600_000).toISOString(),
            bytes: (600 + hour * 120) * MIB,
        })),
        ...overrides,
    }
}

const sessionOf = (id) => ({ useSession: () => ({ data: id ? { user: { id } } : null }) })

function chipModule({ user = 'user', suspects } = {}) {
    return loader({
        react: { useId: () => 'tip-1' },
        'react-icons/lu': named('icon'),
        '@/lib/use-session': sessionOf(user),
        './memory-growth-client': { useMemorySuspects: () => suspects },
    })(ANOMALY + 'MemoryGrowthChip.tsx')
}

test('growth and fit quality read as plain sentences with exact measured values', () => {
    const format = loader()(ANOMALY + 'memory-growth-format.ts')
    assert.equal(format.growthLabel(suspect().fit), '+120.0 MiB/h over 6 h')
    assert.equal(
        format.growthLabel({ growthBytesPerHour: 3 * 1024 ** 3, windowSeconds: 1800 }),
        '+3.0 GiB/h over 30 min',
    )
    assert.equal(format.fitQuality(suspect().fit), 'R² 0.99 · 361 samples · 100% coverage')
    assert.equal(
        format.fitQuality({ rSquared: 0.8512, samples: 70, coverage: 0.804 }),
        'R² 0.85 · 70 samples · 80% coverage',
    )
})

test('the trend line scales time and memory into the drawing area and never invents points', () => {
    const { trendPoints, workloadSuspect } = loader()(ANOMALY + 'memory-growth-format.ts')
    assert.equal(trendPoints(suspect().trend, 90, 30), '0.0,30.0 30.0,20.0 60.0,10.0 90.0,0.0')
    assert.equal(trendPoints([], 90, 30), '')
    assert.equal(trendPoints(suspect().trend.slice(0, 1), 90, 30), '')
    const flat = suspect().trend.map((point) => ({ ...point, bytes: 5 * MIB }))
    assert.deepEqual(
        new Set(
            trendPoints(flat, 90, 30)
                .split(' ')
                .map((pair) => pair.split(',')[1]),
        ),
        new Set(['15.0']),
    )

    const other = suspect({ nodeId: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e02' })
    const process = suspect({ subject: { kind: 'process', id: workloadId, name: 'api' } })
    assert.equal(workloadSuspect([other, process], nodeId, workloadId), undefined)
    assert.equal(workloadSuspect([other, process, suspect()], nodeId, workloadId)?.subject.kind, 'workload')
    assert.equal(workloadSuspect(undefined, nodeId, workloadId), undefined)
})

test('the chip names the growth and the window, draws the trend and explains the fit in a tooltip', () => {
    const { MemoryGrowthChip } = chipModule()
    const tree = renderTree(MemoryGrowthChip({ suspect: suspect() }))
    const text = textContent(tree)
    assert.match(text, /Possible memory growth/)
    assert.match(text, /\+120\.0 MiB\/h over 6 h/)

    const [button] = findElements(tree, ({ type }) => type === 'button')
    const [tooltip] = findElements(tree, ({ props }) => props?.role === 'tooltip')
    assert.equal(button.props['aria-describedby'], tooltip.props.id)
    assert.equal(button.props.type, 'button')
    assert.match(textContent(tooltip), /R² 0\.99 · 361 samples · 100% coverage/)
    assert.match(textContent(tooltip), /Latest reading 1\.3 GiB/)
    assert.match(tooltip.props.className, /group-hover:visible/)
    assert.match(tooltip.props.className, /group-focus-within:visible/)

    const [line] = findElements(tree, ({ type }) => type === 'polyline')
    assert.equal(line.props.points.split(' ').length, 4)
    const [chart] = findElements(tree, ({ type }) => type === 'svg')
    assert.equal(chart.props.role, 'img')
})

test('a chip without a usable trend still shows the growth', () => {
    const { MemoryGrowthChip } = chipModule()
    const tree = renderTree(MemoryGrowthChip({ suspect: suspect({ trend: [] }) }))
    assert.equal(findElements(tree, ({ type }) => type === 'svg').length, 0)
    assert.match(textContent(tree), /\+120\.0 MiB\/h over 6 h/)
})

test('the workload badge appears only for the flagged workload of the signed in account', () => {
    const props = { nodeId, workloadId }
    const shown = chipModule({ suspects: [suspect()] }).MemoryGrowthBadge(props)
    assert.match(textContent(renderTree(shown)), /Possible memory growth/)
    for (const hidden of [
        chipModule({ suspects: [suspect({ nodeId: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e02' })] }),
        chipModule({ suspects: [] }),
        chipModule({ suspects: undefined }),
    ])
        assert.equal(hidden.MemoryGrowthBadge(props), null)
})

function ruleModule({ user = 'user', config, busy = false, error = '' } = {}) {
    const saves = []
    const module = loader({
        '@/components/ui/button': named('ui.button'),
        '@/components/ui/number-stepper': named('ui.stepper'),
        '@/components/ui/combobox': named('ui.combobox'),
        '@/lib/use-session': sessionOf(user),
        './memory-growth-client': {
            useMemoryGrowthRule: () => ({ config, busy, error, save: async (input) => void saves.push(input) }),
        },
    })(ANOMALY + 'MemoryGrowthRuleEditor.tsx')
    return { ...module, saves }
}

const enabledRule = { ...shared.MEMORY_GROWTH_DEFAULTS, enabled: true }

test('the rule editor offers the sustained memory growth rule with every parameter', () => {
    const { MemoryGrowthRuleEditor, saves } = ruleModule({ config: enabledRule })
    const tree = renderTree(MemoryGrowthRuleEditor())
    assert.match(textContent(tree), /Sustained memory growth/)
    const steppers = findElements(tree, ({ type }) => type === 'ui.stepper.NumberStepper')
    assert.deepEqual(
        steppers.map(({ props }) => [props.label, props.value, props.suffix]),
        [
            ['Regression window', 6, ' h'],
            ['Minimum growth', 50, ' MiB/h'],
            ['Minimum fit quality (R²)', 85, '%'],
            ['Minimum samples in the window', 60, ''],
            ['Minimum window coverage', 80, '%'],
            ['Growth must persist for', 15, ' min'],
        ],
    )
    assert.ok(steppers.every(({ props }) => props.disabled === false))

    steppers[1].props.onChange(200)
    steppers[2].props.onChange(90)
    steppers[4].props.onChange(95)
    assert.deepEqual(plain(saves), [{ minGrowthBytesPerHour: 200 * MIB }, { minRSquared: 0.9 }, { minCoverage: 0.95 }])
    const [select] = findElements(tree, ({ type }) => type === 'ui.combobox.Combobox')
    assert.deepEqual(plain(select.props.options.map(({ value }) => value)), ['keep', 'resolve', 'fire'])
    assert.equal(select.props.value, 'keep')
    select.props.onChange('fire')
    assert.deepEqual(plain(saves.at(-1)), { noData: 'fire' })
})

test('the rule can be switched on with the template and the parameters stay locked while it is off', () => {
    const off = ruleModule({ config: { ...enabledRule, enabled: false } })
    const tree = renderTree(off.MemoryGrowthRuleEditor())
    const steppers = findElements(tree, ({ type }) => type === 'ui.stepper.NumberStepper')
    assert.ok(steppers.every(({ props }) => props.disabled === true))
    const [checkbox] = findElements(tree, ({ type }) => type === 'input')
    assert.equal(checkbox.props.checked, false)
    checkbox.props.onChange({ target: { checked: true } })
    assert.deepEqual(plain(off.saves), [{ enabled: true }])
    const [template] = findElements(tree, ({ type }) => type === 'ui.button.Button')
    assert.match(textContent(template), /Enable the Sustained memory growth template/)
    template.props.onClick()
    assert.deepEqual(plain(off.saves.at(-1)), {
        enabled: true,
        windowHours: 6,
        minRSquared: 0.85,
        minGrowthBytesPerHour: 50 * MIB,
        minSamples: 60,
        minCoverage: 0.8,
        confirmMinutes: 15,
        noData: 'keep',
    })
    const on = renderTree(ruleModule({ config: enabledRule }).MemoryGrowthRuleEditor())
    assert.match(
        textContent(findElements(on, ({ type }) => type === 'ui.button.Button')[0]),
        /Reset to template defaults/,
    )
})

test('the rule editor locks while saving, reports errors and hides when signed out', () => {
    const busy = renderTree(ruleModule({ config: enabledRule, busy: true, error: 'Nope.' }).MemoryGrowthRuleEditor())
    assert.ok(
        findElements(busy, ({ type }) => type === 'ui.stepper.NumberStepper').every(({ props }) => props.disabled),
    )
    assert.equal(findElements(busy, ({ props }) => props?.role === 'alert').length, 1)
    assert.match(textContent(renderTree(ruleModule({ config: undefined }).MemoryGrowthRuleEditor())), /Loading rule/)
    assert.equal(ruleModule({ user: null, config: enabledRule }).MemoryGrowthRuleEditor(), null)
})

test('every rule field converts between the editor unit and the stored unit without loss', () => {
    const { MEMORY_GROWTH_FIELDS, MEMORY_GROWTH_TEMPLATE } = loader()(ANOMALY + 'memory-growth-rule.ts')
    for (const field of MEMORY_GROWTH_FIELDS)
        for (const value of [field.min, field.max]) {
            const stored = shared.memoryGrowthConfigSchema.parse({ ...MEMORY_GROWTH_TEMPLATE, ...field.write(value) })
            assert.equal(field.read(stored), value, field.key)
        }
    assert.deepEqual(plain(MEMORY_GROWTH_TEMPLATE), { ...shared.MEMORY_GROWTH_DEFAULTS, enabled: true })
})

function hostModule({ settings, serverEvaluation = true, user = 'user' } = {}) {
    const saves = []
    const module = loader({
        react: { useState: (initial) => [initial, () => undefined] },
        '@/lib/use-session': sessionOf(user),
        '@/components/ui/combobox': named('ui.combobox'),
        '@/components/desktop/alert-delivery': {
            useAlertDelivery: () => ({ loaded: Boolean(settings), settings, serverEvaluation, mutes: [] }),
            saveAlertSettings: async (account, input) => void saves.push([account, input]),
        },
    })(ANOMALY + 'HostNoDataSettings.tsx')
    return { ...module, saves }
}

const hostSettings = { noData: { ...shared.DEFAULT_ALERT_NO_DATA }, serverEvaluation: true }

test('every server host rule has a no-data selector that saves through the account alert settings', () => {
    const { HostNoDataSettings, saves } = hostModule({ settings: hostSettings })
    const tree = renderTree(HostNoDataSettings())
    const selects = findElements(tree, ({ type }) => type === 'ui.combobox.Combobox')
    assert.deepEqual(
        selects.map(({ props }) => [props.label, props.value]),
        [
            ['Offline', 'resolve'],
            ['CPU', 'keep'],
            ['GPU', 'keep'],
            ['Memory', 'keep'],
            ['Storage', 'keep'],
            ['Network upload', 'keep'],
            ['Network download', 'keep'],
        ],
    )
    assert.ok(selects.every(({ props }) => props.disabled === false))
    selects[1].props.onChange('fire')
    assert.deepEqual(plain(saves), [['user', { noData: { cpu: 'fire' } }]])
})

test('the host no-data selectors wait for the account settings and for server evaluation', () => {
    const local = renderTree(hostModule({ settings: hostSettings, serverEvaluation: false }).HostNoDataSettings())
    assert.ok(findElements(local, ({ type }) => type === 'ui.combobox.Combobox').every(({ props }) => props.disabled))
    assert.match(textContent(local), /after alerts are evaluated on the NodeStats server/)
    assert.equal(hostModule({ settings: undefined }).HostNoDataSettings(), null)
    assert.equal(hostModule({ settings: hostSettings, user: null }).HostNoDataSettings(), null)
})

function paletteModule({ account = 'user', suspects, nodes = [], calls = [] } = {}) {
    const providers = []
    const module = loader({
        react: { useMemo: (build) => build() },
        '@/components/desktop/alert-delivery': { useLatest: (value) => ({ current: value }) },
        '@/components/monitor/workload-hierarchy': {
            workloadHierarchy: (items) => items,
            findWorkload: (items, id) => items.find((item) => item.id === id),
        },
        '@/components/palette/palette-context': { usePaletteProvider: (provider) => providers.push(provider) },
        './memory-growth-client': { useMemorySuspects: () => suspects },
    })(ANOMALY + 'useMemoryGrowthPalette.ts')
    const navigation = {
        openNode: (id) => calls.push(['node', id]),
        openWorkload: (id, item) => calls.push(['workload', id, item.id]),
    }
    module.useMemoryGrowthPalette({ account, nodes, navigation })
    return { providers, calls, entries: providers.at(-1)?.entries ?? [] }
}

test('the palette offers Show memory growth suspects and one entry per suspect for a signed in account', () => {
    const slow = suspect({
        subject: { kind: 'workload', id: 'workload.docker.aaaaaaaaaaaa', name: 'worker' },
        fit: { ...suspect().fit, growthBytesPerHour: 60 * MIB },
    })
    const calls = []
    const nodes = [
        {
            id: nodeId,
            workloads: [
                { id: workloadId, name: 'api', kind: 'docker', running: true },
                { id: 'workload.docker.aaaaaaaaaaaa', name: 'worker', kind: 'docker', running: true },
            ],
        },
    ]
    const { providers, entries } = paletteModule({ suspects: [suspect(), slow], nodes, calls })
    assert.equal(providers.at(-1).id, 'memory-growth')
    assert.equal(providers.at(-1).account, 'user')
    const [summary, ...perSuspect] = entries
    assert.equal(summary.title, 'Show memory growth suspects')
    assert.equal(summary.kind, 'action')
    assert.equal(summary.icon, 'workloads')
    assert.equal(summary.subtitle, '2 suspects, fastest api')
    assert.deepEqual(plain(summary.availability()), { enabled: true })
    summary.run()
    assert.deepEqual(calls, [['workload', nodeId, workloadId]])

    assert.deepEqual(
        perSuspect.map((entry) => [entry.title, entry.subtitle, entry.badge]),
        [
            ['api memory growth', 'Build server · +120.0 MiB/h over 6 h', 'Memory growth'],
            ['worker memory growth', 'Build server · +60.0 MiB/h over 6 h', 'Memory growth'],
        ],
    )
    assert.equal(new Set(entries.map(({ id }) => id)).size, entries.length)
    perSuspect[1].run()
    assert.deepEqual(calls.at(-1), ['workload', nodeId, 'workload.docker.aaaaaaaaaaaa'])
})

test('the palette entry explains itself without suspects and a vanished workload falls back to its node', () => {
    const empty = paletteModule({ suspects: undefined }).entries
    assert.equal(empty.length, 1)
    assert.equal(empty[0].availability().enabled, false)
    assert.match(empty[0].availability().reason, /No workload shows sustained memory growth/)
    empty[0].run()

    const calls = []
    const { entries } = paletteModule({ suspects: [suspect()], nodes: [{ id: nodeId, workloads: [] }], calls })
    assert.equal(entries[1].availability().enabled, false)
    entries[0].run()
    assert.deepEqual(calls, [['node', nodeId]])
})

test('a signed out session registers no memory growth entries', () => {
    const { providers } = paletteModule({ account: null, suspects: [suspect()] })
    assert.equal(providers.at(-1), null)
})

test('the memory growth family can be snoozed and is labeled in the snooze list', () => {
    const routing = loader({
        '@fullstack-starter/shared/workspace-panel': { localAlertMuteKey: () => '' },
    })('components/desktop/alert-routing.ts')
    assert.equal(routing.SNOOZE_RULE_LABELS.memory_growth, 'Sustained memory growth')
})

function clientModule(responses) {
    const calls = []
    const cleanups = []
    const module = loader(
        {
            react: {
                useEffect: (effect) => {
                    const cleanup = effect()
                    if (cleanup) cleanups.push(cleanup)
                },
                useState: (initial) => [initial, () => undefined],
                useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
            },
            '@/components/monitor/data': {
                monitor: async (path, method = 'GET', body) => {
                    calls.push([method, path, body])
                    const answer = responses[method + ' ' + path]
                    if (answer instanceof Error) throw answer
                    return answer
                },
            },
        },
        { setInterval: () => 0, clearInterval: () => undefined, document: { hidden: false } },
    )(ANOMALY + 'memory-growth-client.ts')
    return { ...module, calls, cleanups }
}

const suspectsAnswer = (suspects) => ({
    suspects,
    config: { ...shared.MEMORY_GROWTH_DEFAULTS, enabled: true },
    now: '2026-01-01T12:00:00.000Z',
})
const flush = () => new Promise((done) => setTimeout(done, 0))

test('suspects are read once for every view of an account and never shared with another account', async () => {
    const answer = suspectsAnswer([suspect()])
    const client = clientModule({ 'GET /anomaly/suspects': answer })
    assert.equal(client.useMemorySuspects('first'), undefined)
    client.useMemorySuspects('first')
    await flush()
    assert.equal(client.calls.length, 1)
    assert.equal(client.useMemorySuspects('first')?.length, 1)
    assert.equal(client.useMemorySuspects('second'), undefined)
    assert.equal(client.useMemorySuspects(undefined), undefined)
    await flush()
    assert.equal(client.calls.length, 2)
    for (const cleanup of client.cleanups) cleanup()
})

test('a failed or malformed answer keeps the previous suspects and shows nothing new', async () => {
    const broken = clientModule({ 'GET /anomaly/suspects': new Error('down') })
    broken.useMemorySuspects('first')
    await flush()
    assert.equal(broken.useMemorySuspects('first'), undefined)
    const malformed = clientModule({ 'GET /anomaly/suspects': { suspects: [{ nodeId: 'not-a-uuid' }] } })
    malformed.useMemorySuspects('first')
    await flush()
    assert.equal(malformed.useMemorySuspects('first'), undefined)
})

test('saving the rule sends only the changed fields and publishes the validated answer', async () => {
    const stored = { ...shared.MEMORY_GROWTH_DEFAULTS, enabled: true, windowHours: 12 }
    const client = clientModule({ 'PUT /anomaly/config': stored, 'GET /anomaly/config': stored })
    assert.deepEqual(await client.saveMemoryGrowthConfig('user', { windowHours: 12 }), stored)
    assert.deepEqual(client.calls[0], ['PUT', '/anomaly/config', { windowHours: 12 }])
    assert.equal(client.useMemoryGrowthRule('user').config.windowHours, 12)
    assert.equal(client.useMemoryGrowthRule('other').config, undefined)
    const invalid = clientModule({ 'PUT /anomaly/config': { enabled: 'yes' } })
    await assert.rejects(invalid.saveMemoryGrowthConfig('user', { enabled: true }))
})

test('the existing screens only gain additive hooks for the new feature', () => {
    const read = (path) => readFileSync(new URL('../src/components/' + path, import.meta.url), 'utf8')
    assert.match(
        read('monitor/WorkloadView.tsx'),
        /signedIn && !local && <MemoryGrowthBadge nodeId=\{node\.id\} workloadId=\{item\.id\} \/>/,
    )
    assert.match(read('monitor/Dashboard.tsx'), /useMemoryGrowthPalette\(\{\s*account: user \?\? null,/)
    assert.match(
        read('monitor/prometheus-alerts.tsx'),
        /<NoDataSelect[\s\S]*?draft\.noData \?\? DEFAULT_PROMETHEUS_ALERT_NO_DATA/,
    )
    const settings = loader({
        '@/components/monitor/anomaly/HostNoDataSettings': named('anomaly'),
        '@/components/monitor/anomaly/MemoryGrowthRuleEditor': named('anomaly'),
        '@/components/monitor/processes/ProcessAlertRules': named('processes'),
        '@/components/ui/number-stepper': named('ui.stepper'),
        '@fullstack-starter/shared/workspace-panel': {},
    })('components/desktop/AlertSettings.tsx')
    const tree = renderTree(
        settings.AlertSettings({
            rules: { ...shared.DEFAULT_ALERT_NO_DATA, durationSeconds: 1 },
            save: () => undefined,
        }),
    )
    const names = findElements(tree, ({ type }) => String(type).startsWith('anomaly.')).map(({ type }) => type)
    assert.deepEqual(names, ['anomaly.HostNoDataSettings', 'anomaly.MemoryGrowthRuleEditor'])
})

test('the Prometheus no-data selector offers the three behaviors of the shared policy', () => {
    const { NO_DATA_OPTIONS, NoDataSelect } = loader({ '@/components/ui/combobox': named('ui.combobox') })(
        ANOMALY + 'NoDataSelect.tsx',
    )
    assert.deepEqual(plain(NO_DATA_OPTIONS.map(({ value }) => value)), [...shared.ALERT_NO_DATA_BEHAVIORS])
    const [select] = findElements(
        renderTree(NoDataSelect({ label: 'When the query returns no data', value: 'keep', onChange: () => undefined })),
        ({ type }) => type === 'ui.combobox.Combobox',
    )
    assert.equal(select.props.label, 'When the query returns no data')
})
