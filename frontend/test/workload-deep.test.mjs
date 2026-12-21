import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'
import {
    imageFreshnessPayload,
    section,
    workload,
    workloadDeepPayload,
    workloadInventoryPayload,
} from './workload-deep-fixtures.mjs'

const dir = new URL('../src/components/monitor/workload-deep/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir), {})

const sections = load('deep-sections.ts')
const model = load('deep-model.ts')
const summary = load('deep-summary.ts')
const engineNotes = load('engine-notes.ts')
const hierarchy = loadTsModule(new URL('../workload-hierarchy.ts', dir), {})

const deep = () => sections.readWorkloadDeep(section('workloadDeep', workloadDeepPayload))
const byName = (name) => deep().containers.find((container) => container.name === name)

test('the deep section keeps the waiting reason and the last exit of a container apart', () => {
    const reading = deep()
    assert.equal(reading.containers.length, 7)
    assert.equal(reading.claims.length, 4)
    assert.equal(reading.skipped, 0)
    const api = byName('api-7d9/api')
    assert.equal(api.waiting.reason, 'CrashLoopBackOff')
    assert.deepEqual([api.lastExit.code, api.lastExit.oomKilled, api.lastExit.reason], [137, true, 'OOMKilled'])
})

test('a section without data reads as undefined and a newer vocabulary reads as unknown instead of failing', () => {
    assert.equal(sections.readWorkloadDeep(undefined), undefined)
    assert.equal(sections.readWorkloadDeep(section('workloadDeep', undefined, { freshness: 'denied' })), undefined)
    const reading = sections.readWorkloadDeep(
        section('workloadDeep', {
            engines: { docker: 'quarantined', kubernetes: 'available' },
            containers: [{ id: 'a', state: 'hibernating' }, { name: 'no id' }, 7],
            claims: [{ id: 'c', usage: { state: 'resizing', percent: 12 } }],
        }),
    )
    assert.equal(reading.engines.docker, 'unknown')
    assert.equal(reading.containers.length, 1)
    assert.equal(reading.containers[0].state, 'unknown')
    assert.equal(reading.skipped, 2)
    assert.equal(reading.claims[0].usage.state, 'unknown')
    assert.equal(model.judgeClaim(reading.claims[0]).percent, undefined)
})

test('an out of memory kill is told apart from a plain crash loop by the exit and not by the waiting reason', () => {
    assert.equal(model.judgeContainer(byName('api-7d9/api')), 'oom-killed')
    assert.equal(model.judgeContainer(byName('worker-5b4/worker')), 'crash-loop')
    const oom = model.describeLastExit(byName('api-7d9/api'))
    const crash = model.describeLastExit(byName('worker-5b4/worker'))
    assert.match(oom.text, /out of memory/)
    assert.doesNotMatch(crash.text, /out of memory/)
    assert.equal(model.describeCurrent(byName('api-7d9/api')).text, 'CrashLoopBackOff')
    assert.equal(model.describeCurrent(byName('api-7d9/api')).tone, 'danger')
})

test('exit code 137 alone is not read as out of memory without the flag', () => {
    const killed = {
        id: 'x',
        state: 'waiting',
        waiting: { reason: 'CrashLoopBackOff' },
        lastExit: { code: 137, reason: 'Error', oomKilled: false },
    }
    assert.equal(model.judgeContainer(killed), 'crash-loop')
})

test('image pull problems, waiting, healthy, restarted, completed and failed containers each have a verdict', () => {
    assert.equal(model.judgeContainer(byName('web-1c2/web')), 'image-pull')
    assert.equal(model.judgeContainer({ id: 'a', waiting: { reason: 'ContainerCreating' } }), 'waiting')
    assert.equal(model.judgeContainer(byName('redis')), 'healthy')
    assert.equal(model.judgeContainer(byName('cache-9aa/cache')), 'restarted')
    assert.equal(model.judgeContainer(byName('migrate')), 'completed')
    assert.equal(model.judgeContainer({ id: 'a', state: 'exited', lastExit: { code: 2, reason: 'Error' } }), 'failed')
    assert.equal(model.judgeContainer({ id: 'a', state: 'exited' }), 'failed')
    assert.equal(model.judgeContainer({ id: 'a' }), 'unknown')
    assert.deepEqual(Object.keys(model.VERDICT_VIEWS).sort(), [
        'completed',
        'crash-loop',
        'failed',
        'healthy',
        'image-pull',
        'oom-killed',
        'restarted',
        'unknown',
        'waiting',
    ])
})

test('a container without a finished run says so instead of showing an exit of zero', () => {
    assert.equal(model.describeLastExit(byName('redis')), undefined)
    assert.equal(model.describeLastExit(byName('migrate')).tone, 'muted')
})

test('records of one id with another instance are generations ordered by start time', () => {
    const generations = model.generationsOf(deep().containers)
    assert.deepEqual([...generations.keys()], ['docker/local/_/container/redis'])
    const [older, newer] = generations.get('docker/local/_/container/redis')
    assert.equal(older.instance, 'c0ffee000001')
    assert.deepEqual(model.generationOf(generations, newer), { index: 2, total: 2 })
    assert.equal(model.generationOf(generations, byName('migrate')), undefined)
})

test('a container that got a new instance while the view was open stays marked as recreated', () => {
    const first = [
        { id: 'a', instance: '1' },
        { id: 'b', instance: '1' },
    ]
    const state0 = { signature: '', instances: new Map(), recreated: new Set() }
    const state1 = model.detectRecreated(state0, first, 's1')
    assert.equal(state1.recreated.size, 0)
    const state2 = model.detectRecreated(
        state1,
        [
            { id: 'a', instance: '2' },
            { id: 'b', instance: '1' },
        ],
        's2',
    )
    assert.deepEqual([...state2.recreated], ['a'])
    const state3 = model.detectRecreated(
        state2,
        [
            { id: 'a', instance: '2' },
            { id: 'b', instance: '1' },
        ],
        's3',
    )
    assert.deepEqual([...state3.recreated], ['a'])
    assert.equal(model.detectRecreated(state2, [{ id: 'c' }], 's4').instances.size, 0)
})

test('containers of a workload are found by name, by pod and through the members of a group', () => {
    const containers = deep().containers
    const names = (target) => model.containersOf(target, containers).map(({ name }) => name)
    assert.deepEqual(names(workload('redis')), ['redis', 'redis'])
    assert.deepEqual(names(workload('api-7d9', { kind: 'kubernetes' })), ['api-7d9/api'])
    assert.deepEqual(names(workload('api-7d9/api', { kind: 'kubernetes' })), ['api-7d9/api'])
    assert.deepEqual(
        names(
            workload('api', {
                kind: 'kubernetes',
                deployment: true,
                members: [workload('api-7d9', { kind: 'kubernetes' })],
            }),
        ),
        ['api-7d9/api'],
    )
    assert.deepEqual(names(workload('shop', { kind: 'kubernetes', level: 'Kubernetes namespace' })).length, 4)
    assert.deepEqual(names(workload('unrelated')), [])
})

test('claims belong to the namespace of the workload and to a claim named like it', () => {
    const reading = deep()
    const target = workload('api-7d9', { kind: 'kubernetes' })
    const matched = model.containersOf(target, reading.containers)
    assert.deepEqual(
        model.claimsOf(target, matched, reading.claims).map(({ name }) => name),
        ['data-api', 'data-cold', 'data-new'],
    )
    assert.deepEqual(
        model.claimsOf(workload('elsewhere'), [], reading.claims).map(({ name }) => name),
        ['elsewhere'],
    )
    assert.deepEqual(model.claimsOf(workload('redis'), [], reading.claims), [])
})

test('a percentage exists only for usage that was measured and the claim size never produces one', () => {
    const [api, cold, fresh] = deep().claims
    const measured = model.judgeClaim(api)
    assert.deepEqual([measured.label, measured.tone, measured.percent], ['90 % used', 'danger', 90])
    const notMounted = model.judgeClaim(cold)
    assert.deepEqual([notMounted.label, notMounted.percent], ['Not mounted', undefined])
    const unavailable = model.judgeClaim(fresh)
    assert.deepEqual([unavailable.label, unavailable.percent], ['Usage not available', undefined])
    const unknown = model.judgeClaim({ id: 'x', requestedBytes: 1_000_000, provisionedBytes: 1_000_000 })
    assert.deepEqual([unknown.label, unknown.percent], ['Usage unknown', undefined])
    assert.match(unknown.detail, /not turned into a percentage/)
    const measuredWithoutPercent = model.judgeClaim({
        id: 'y',
        usage: { state: 'measured', usedBytes: 5, capacityBytes: 10 },
    })
    assert.equal(measuredWithoutPercent.percent, undefined)
})

test('claim tone follows the warning and the problem thresholds', () => {
    const claim = (percent) => model.judgeClaim({ id: 'p', usage: { state: 'measured', percent } })
    assert.equal(claim(79.9).tone, 'ok')
    assert.equal(claim(model.CLAIM_WARN_PERCENT).tone, 'warn')
    assert.equal(claim(89.9).tone, 'warn')
    assert.equal(claim(model.CLAIM_DANGER_PERCENT).tone, 'danger')
    assert.equal(claim(0).tone, 'ok')
})

test('the summary counts what needs attention and counts unmeasured claims apart', () => {
    const reading = deep()
    const counts = summary.summarizeDeep(reading.containers, reading.claims)
    assert.deepEqual(
        [
            counts.containers,
            counts.oomKilled,
            counts.crashLoop,
            counts.imagePull,
            counts.restarted,
            counts.claims,
            counts.fullClaims,
            counts.unmeasuredClaims,
        ],
        [7, 1, 1, 1, 1, 4, 1, 2],
    )
})

test('the freshness reading keeps the opt-in state and an unknown state reads as unknown', () => {
    const reading = sections.readImageFreshness(section('imageFreshness', imageFreshnessPayload))
    assert.equal(reading.enabled, true)
    assert.equal(reading.images.length, 4)
    const off = sections.readImageFreshness(
        section('imageFreshness', { version: 1, enabled: false, complete: true, images: [] }),
    )
    assert.equal(off.enabled, false)
    assert.equal(off.images.length, 0)
    const odd = sections.readImageFreshness(
        section('imageFreshness', { enabled: true, images: [{ reference: 'a', state: 'fresh-ish' }] }),
    )
    assert.equal(model.judgeFreshness(odd.images[0]).label, 'Unknown')
    assert.equal(sections.readImageFreshness(section('imageFreshness', undefined, { freshness: 'unknown' })), undefined)
})

test('an image whose registry digest is unknown is never shown as up to date and names the reason', () => {
    const [current, outdated, auth, unreachable] = sections.readImageFreshness(
        section('imageFreshness', imageFreshnessPayload),
    ).images
    assert.equal(model.judgeFreshness(current).tone, 'ok')
    assert.equal(model.judgeFreshness(outdated).label, 'Newer image available')
    assert.deepEqual([model.judgeFreshness(auth).label, model.judgeFreshness(auth).tone], ['Unknown', 'muted'])
    assert.match(model.judgeFreshness(auth).detail, /credentials/)
    assert.match(model.judgeFreshness(unreachable).detail, /could not be reached/)
    assert.match(model.judgeFreshness({ reference: 'x', state: 'unknown', reason: 'brandNew' }).detail, /brandNew/)
})

test('image references are spelled like the registry check spells them', () => {
    assert.equal(model.canonicalReference('redis', '7'), 'docker.io/library/redis:7')
    assert.equal(model.canonicalReference('nginx', undefined), 'docker.io/library/nginx:latest')
    assert.equal(model.canonicalReference('bitnami/redis', '7.2'), 'docker.io/bitnami/redis:7.2')
    assert.equal(model.canonicalReference('index.docker.io/library/redis', '7'), 'docker.io/library/redis:7')
    assert.equal(model.canonicalReference('registry.example.com/shop/api', '1.4'), 'registry.example.com/shop/api:1.4')
    assert.equal(model.canonicalReference('localhost:5000/app', 'dev'), 'localhost:5000/app:dev')
})

test('the images of a workload come from the inventory and only their results are shown', () => {
    const refs = sections.readWorkloadImages(section('workloadInventory', workloadInventoryPayload))
    assert.equal(refs.length, 3)
    const reading = sections.readImageFreshness(section('imageFreshness', imageFreshnessPayload))
    const results = (target) => {
        const matched = model.containersOf(target, deep().containers)
        return model.freshnessOf(model.imageRefsOf(target, matched, refs), reading).map(({ reference }) => reference)
    }
    assert.deepEqual(results(workload('api', { kind: 'kubernetes' })), ['registry.example.com/shop/api:1.4'])
    assert.deepEqual(results(workload('redis')), ['docker.io/library/redis:7'])
    assert.deepEqual(results(workload('unrelated')), [])
    assert.equal(sections.readWorkloadImages(undefined), undefined)
})

test('a pod finds the image of its deployment through the generated pod name', () => {
    const refs = sections.readWorkloadImages(section('workloadInventory', workloadInventoryPayload))
    const pod = workload('api-7d9', { kind: 'kubernetes' })
    const matched = model.containersOf(pod, deep().containers)
    assert.deepEqual(
        model.imageRefsOf(pod, matched, refs).map((ref) => ref.workload),
        ['api'],
    )
    assert.deepEqual(model.imageRefsOf(pod, [], refs), [])
    const otherNamespace = deep().containers.map((container) => ({ ...container, namespace: 'other' }))
    assert.deepEqual(model.imageRefsOf(pod, otherNamespace, refs), [])
})

test('every engine that was not read is named and an engine that was read says nothing', () => {
    const notes = engineNotes.engineNotes({
        engines: { docker: 'available', kubernetes: 'denied' },
        containers: [],
        claims: [],
        skipped: 0,
    })
    assert.equal(notes.length, 1)
    assert.equal(notes[0].tone, 'danger')
    assert.match(notes[0].title, /Kubernetes/)
    assert.equal(engineNotes.engineNotes({ engines: {}, containers: [], claims: [], skipped: 0 }).length, 0)
    const states = ['unavailable', 'denied', 'unsupported', 'unknown'].map((state) =>
        engineNotes.describeEngineAccess('Docker', state),
    )
    assert.equal(new Set(states.map(({ title }) => title)).size, 4)
    assert.equal(engineNotes.describeEngineAccess('Docker', 'available'), undefined)
})

test('engine notes of a workload view only concern the engine of the selected workload', () => {
    const reading = {
        engines: { docker: 'available', kubernetes: 'unavailable' },
        containers: [],
        claims: [],
        skipped: 0,
    }
    assert.equal(engineNotes.engineNotes(reading).length, 1)
    assert.deepEqual(engineNotes.engineNotes(reading, 'docker'), [])
    assert.match(engineNotes.engineNotes(reading, 'kubernetes')[0].title, /Kubernetes/)
    assert.deepEqual(engineNotes.engineNotes(reading, 'vm'), [])
    const dockerDown = { ...reading, engines: { docker: 'denied', kubernetes: 'unavailable' } }
    assert.deepEqual(
        engineNotes.engineNotes(dockerDown, 'docker').map(({ title }) => title),
        ['Docker is not readable'],
    )
})

test('reported runtime, project and service rows keep their members so the container counts match', () => {
    const container = (name, details = {}) => ({
        id: `docker/local/_/container/${name}`,
        engine: 'docker',
        name,
        ...details,
    })
    const containers = [
        container('shop-web-1'),
        container('shop-db-1'),
        container('other-api-1'),
        container('standalone'),
    ]
    const compose = (name, project, service) => workload(name, { composeProject: project, composeService: service })
    const rows = [
        workload('Docker', { id: 'runtime', level: 'Docker runtime' }),
        workload('shop', { id: 'project:shop', level: 'Docker Compose project' }),
        workload('shop / web', {
            id: 'service:web',
            level: 'Docker service',
            composeProject: 'shop',
            composeService: 'web',
        }),
        compose('shop-web-1', 'shop', 'web'),
        compose('shop-db-1', 'shop', 'db'),
        compose('other-api-1', 'other', 'api'),
        workload('standalone'),
    ]
    const [runtime] = hierarchy.workloadHierarchy(rows)
    const project = runtime.children.find(({ item }) => item.id === 'project:shop')
    const service = project.children.find(({ item }) => item.id === 'service:web')
    const counts = (target) => model.containersOf(target, containers).length
    assert.equal(counts(runtime.item), 4)
    assert.equal(counts(project.item), 2)
    assert.equal(counts(service.item), 1)
    assert.equal(runtime.item.level, 'Docker runtime')
})
