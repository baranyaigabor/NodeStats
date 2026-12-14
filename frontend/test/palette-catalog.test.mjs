import test from 'node:test'
import assert from 'node:assert/strict'
import { createNodeActionPolicy, readNodeCapabilities } from '../src/components/palette/palette-availability.ts'
import {
    buildAppViewEntries,
    buildWorkspaceEntries,
    hostViewEntry,
    scopeLabel,
} from '../src/components/palette/palette-catalog.ts'
import { activateEntry } from '../src/components/palette/palette-keyboard.ts'
import { createSearchIndex, searchEntries } from '../src/components/palette/palette-search.ts'
import { branches, dockerSupport, node, recordingNavigation, workload } from './palette-fixtures.mjs'

const policyFor = (overrides = {}) =>
    createNodeActionPolicy({
        signedIn: true,
        local: false,
        localWorkloadControl: true,
        localTaskControl: true,
        capabilities: null,
        isOnline: () => true,
        ...overrides,
    })

const source = (nodeInfo, workloads, extra = {}) => ({
    node: nodeInfo,
    local: false,
    folderName: 'Production',
    branches: branches(...workloads),
    policy: policyFor(),
    taskManager: false,
    ...extra,
})

const build = (nodes, navigation = recordingNavigation()) =>
    buildWorkspaceEntries({ nodes, support: dockerSupport, navigation })

const byId = (entries, id) => entries.find((entry) => entry.id === id)

test('the catalog holds nodes, workloads, host views and the actions of the existing catalog', () => {
    const entries = build([source(node('n1', 'web-1'), [workload('workload.docker.aaaaaaaaaaaa', 'nginx')])])
    assert.deepEqual(
        entries.map(({ id }) => id),
        [
            'view:fleet',
            'action:connect-node',
            'node:n1',
            'view:workloads:n1',
            'view:events:n1',
            'workload:n1:workload.docker.aaaaaaaaaaaa',
            'action:stop:n1:workload.docker.aaaaaaaaaaaa',
            'action:restart:n1:workload.docker.aaaaaaaaaaaa',
            'action:logs:n1:workload.docker.aaaaaaaaaaaa',
        ],
    )
    assert.equal(byId(entries, 'action:restart:n1:workload.docker.aaaaaaaaaaaa').title, 'Restart nginx')
    assert.equal(byId(entries, 'action:logs:n1:workload.docker.aaaaaaaaaaaa').title, 'Get logs for nginx')
})

test('several workloads with the same name stay distinguishable by node and path', () => {
    const web = node('n1', 'web-1')
    const db = node('n2', 'db-1')
    const shopWeb = { item: workload('workload.docker.bbbbbbbbbbbb', 'nginx', { composeProject: 'shop' }) }
    const blogWeb = { item: workload('workload.docker.cccccccccccc', 'nginx', { composeProject: 'blog' }) }
    const entries = build([
        source(web, [], {
            branches: [
                {
                    item: workload('docker-root', 'Docker', { level: 'Docker runtime' }),
                    children: [
                        {
                            item: workload('project:shop', 'shop', { level: 'Docker Compose project' }),
                            label: 'shop',
                            children: [shopWeb],
                        },
                        {
                            item: workload('project:blog', 'blog', { level: 'Docker Compose project' }),
                            label: 'blog',
                            children: [blogWeb],
                        },
                    ],
                },
            ],
        }),
        source(db, [workload('workload.docker.dddddddddddd', 'nginx')]),
    ])
    const nginxRestarts = entries.filter(
        ({ id, title }) => id.startsWith('action:restart:') && title === 'Restart nginx',
    )
    assert.equal(nginxRestarts.length, 3)
    assert.equal(new Set(nginxRestarts.map(({ id }) => id)).size, 3)
    assert.deepEqual(nginxRestarts.map(({ subtitle }) => subtitle).sort(), [
        'db-1',
        'web-1 · Docker › blog',
        'web-1 · Docker › shop',
    ])
    const hits = searchEntries(createSearchIndex(entries), 'restart nginx').map(({ entry }) => entry)
    assert.equal(hits.length, 3)
    assert.equal(new Set(hits.map(({ subtitle }) => subtitle)).size, 3)
    assert.equal(
        searchEntries(createSearchIndex(entries), 'restart nginx shop')[0].entry.subtitle,
        'web-1 · Docker › shop',
    )
})

test('identical node names are told apart by their folder and host name', () => {
    const entries = build([
        source(node('n1', 'server', { hostname: 'alpha' }), [], { folderName: 'Production' }),
        source(node('n2', 'server', { hostname: 'beta' }), [], { folderName: undefined }),
        source(node('n3', 'server'), [], { local: true, folderName: undefined }),
    ])
    const subtitles = entries.filter(({ kind }) => kind === 'node').map(({ subtitle }) => subtitle)
    assert.deepEqual(subtitles, ['Production · alpha · linux', 'Ungrouped · beta · linux', 'This machine · linux'])
    assert.equal(scopeLabel({ local: true }), 'This machine')
})

test('actions of a read-only node are listed disabled with the reason while navigation stays available', () => {
    const readOnly = readNodeCapabilities({
        capabilities: { readOnly: true, effective: { dockerControl: false, logRead: true, processKill: false } },
    })
    const entries = build([
        source(node('n1', 'nas'), [workload('workload.docker.aaaaaaaaaaaa', 'plex')], {
            policy: policyFor({ capabilities: readOnly }),
            taskManager: true,
        }),
    ])
    const restart = byId(entries, 'action:restart:n1:workload.docker.aaaaaaaaaaaa')
    assert.equal(restart.availability().enabled, false)
    assert.equal(restart.availability().code, 'read-only')
    assert.equal(byId(entries, 'action:logs:n1:workload.docker.aaaaaaaaaaaa').availability().enabled, true)
    assert.equal(byId(entries, 'action:force-quit:n1').availability().code, 'read-only')
    for (const id of ['node:n1', 'workload:n1:workload.docker.aaaaaaaaaaaa', 'view:tasks:n1', 'view:events:n1']) {
        assert.equal(byId(entries, id).availability().enabled, true, id)
    }
})

test('a disabled entry never starts its flow, even when run is called directly through the activation path', () => {
    const navigation = recordingNavigation()
    const entries = build(
        [
            source(node('n1', 'nas'), [workload('workload.docker.aaaaaaaaaaaa', 'plex')], {
                policy: policyFor({ isOnline: () => false }),
            }),
        ],
        navigation,
    )
    const restart = byId(entries, 'action:restart:n1:workload.docker.aaaaaaaaaaaa')
    const result = activateEntry(restart)
    assert.equal(result.status, 'blocked')
    assert.match(result.reason, /offline or its data is stale/)
    assert.deepEqual(navigation.calls, [])
})

test('running an enabled action selects the workload and leaves the confirmation to the existing controls', () => {
    const navigation = recordingNavigation()
    const item = workload('workload.docker.aaaaaaaaaaaa', 'plex')
    const entries = build([source(node('n1', 'nas'), [item])], navigation)
    assert.deepEqual(activateEntry(byId(entries, 'action:restart:n1:workload.docker.aaaaaaaaaaaa')), { status: 'ran' })
    assert.deepEqual(activateEntry(byId(entries, 'workload:n1:workload.docker.aaaaaaaaaaaa')), { status: 'ran' })
    assert.deepEqual(activateEntry(byId(entries, 'node:n1')), { status: 'ran' })
    assert.deepEqual(navigation.calls, [
        ['runWorkloadAction', 'n1', item, 'restart'],
        ['openWorkload', 'n1', item],
        ['openNode', 'n1'],
    ])
})

test('signed-out sessions and unprepared local machines see the actions disabled with a reason', () => {
    const signedOut = build([
        source(node('n1', 'nas'), [workload('workload.docker.aaaaaaaaaaaa', 'plex')], {
            policy: policyFor({ signedIn: false }),
        }),
    ])
    assert.equal(byId(signedOut, 'action:stop:n1:workload.docker.aaaaaaaaaaaa').availability().code, 'signed-out')
    const local = build([
        source(node('local', 'This machine'), [workload('workload.docker.aaaaaaaaaaaa', 'plex')], {
            local: true,
            policy: policyFor({ local: true, localWorkloadControl: false }),
        }),
    ])
    assert.equal(byId(local, 'action:stop:local:workload.docker.aaaaaaaaaaaa').availability().code, 'local-disabled')
})

test('the virtual machine folder is skipped while its children keep the folder in their path', () => {
    const entries = build([
        source(node('n1', 'host'), [], {
            branches: [
                {
                    item: { id: 'vm', kind: 'vm', name: 'Virtual machines', running: true },
                    children: [{ item: { id: 'vm.1', kind: 'vm', name: 'builder', running: true } }],
                },
            ],
        }),
    ])
    assert.equal(byId(entries, 'workload:n1:vm'), undefined)
    const vm = byId(entries, 'workload:n1:vm.1')
    assert.equal(vm.subtitle, 'host · Virtual machines')
    assert.equal(vm.badge, 'Virtual machine')
    assert.equal(entries.filter(({ id }) => id.startsWith('action:') && id.includes(':vm.1')).length, 0)
})

test('the Task Manager entries exist only for nodes that have one', () => {
    const without = build([source(node('n1', 'a'), [])])
    const withTasks = build([source(node('n2', 'b'), [], { taskManager: true })])
    assert.equal(byId(without, 'view:tasks:n1'), undefined)
    assert.equal(byId(withTasks, 'view:tasks:n2').title, 'Task Manager')
    assert.equal(byId(withTasks, 'action:force-quit:n2').title, 'Force quit a process on b')
})

test('a host view entry has the same id wherever it is built', () => {
    const open = () => {}
    const scope = { node: { id: 'n1', name: 'web-1' }, local: false, folderName: 'Production' }
    const storage = hostViewEntry(scope, 'storage', open)
    assert.equal(storage.id, 'view:storage:n1')
    assert.equal(storage.subtitle, 'web-1 · Production')
    assert.equal(hostViewEntry({ ...scope, local: true }, 'storage', open).subtitle, 'web-1 · This machine')
    assert.equal(storage.run, open)
})

test('application pages follow the session: no profile when signed out, no downloads in the desktop app', () => {
    const navigate = () => {}
    const ids = (overrides) =>
        buildAppViewEntries({ signedIn: true, desktop: false, workspaceHref: '/user/u1', navigate, ...overrides }).map(
            ({ id }) => id,
        )
    assert.deepEqual(ids({}), [
        'view:workspace',
        'view:prometheus',
        'view:compare',
        'view:downloads',
        'view:settings',
        'view:profile',
    ])
    assert.deepEqual(ids({ desktop: true }), [
        'view:workspace',
        'view:prometheus',
        'view:compare',
        'view:settings',
        'view:profile',
    ])
    assert.deepEqual(ids({ signedIn: false, desktop: true }), ['view:workspace', 'view:prometheus', 'view:settings'])
    assert.deepEqual(ids({ signedIn: false }), ['view:downloads', 'view:settings'])
})

test('application page entries navigate to their routes', () => {
    const visited = []
    const entries = buildAppViewEntries({
        signedIn: true,
        desktop: false,
        workspaceHref: '/user/u1',
        navigate: (href) => visited.push(href),
    })
    for (const entry of entries) entry.run()
    assert.deepEqual(visited, ['/user/u1', '/prometheus', '/compare', '/downloads', '/desktop', '/profile'])
})
