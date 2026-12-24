import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CLEANUP_BUNDLES_FEATURE,
    CLEANUP_CACHE_NEW_MS,
    CLEANUP_CACHE_STALE_MS,
    CLEANUP_CRASH_WINDOW_MS,
    CLEANUP_EXPERIMENT_MS,
    CLEANUP_HISTORY_MAX_CHOICES_PER_NODE,
    CLEANUP_LAST_RUN_RECENT_MS,
    CLEANUP_ONE_OFF_MAX_WRITABLE_BYTES,
    CLEANUP_ORPHAN_MS,
    CLEANUP_PROTECTED_REASON,
    CLEANUP_RECENT_MS,
    CLEANUP_REGRET_COMPOSE_GRACE_MS,
    CLEANUP_REGRET_WINDOW_MS,
    CLEANUP_RULESET,
    CLEANUP_RULE_CODES,
    CLEANUP_UNTICK_SUGGESTION_THRESHOLD,
    CleanupAssessmentSchema,
    CleanupBundleSchema,
    CleanupChoiceInputSchema,
    CleanupInventoryResourceSchema,
    CleanupPinSuggestionListSchema,
    CleanupProtectedRefusalSchema,
    CleanupProtectionInputSchema,
    assessCleanupInventory,
    cleanupBundleHolders,
    cleanupBundleSelectionBlock,
    cleanupExecutionOrder,
    cleanupImageRef,
    cleanupImageRepository,
    cleanupIsProtected,
    cleanupMissingBundleHolders,
    cleanupObservationKeys,
    cleanupRegretKey,
    computeCleanupBundles,
    sortCleanupItemsByDependency,
    cleanupSelectionBlock,
    matchCleanupProtection,
    matchCleanupProtections,
} from '../dist/index.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-21T12:00:00.000Z')
const ago = (ms) => new Date(NOW - ms).toISOString()
const at = (iso) => iso

/** A contract valid inventory resource. The parse also proves the fixture is one the server accepts. */
function resource(kind, name, facts, overrides = {}) {
    return CleanupInventoryResourceSchema.parse({
        id: `docker/local/_/${kind}/${name}`,
        kind,
        engine: 'docker',
        name,
        instance: `instance-${name}`,
        estimatedBytes: 1_000_000,
        inUse: false,
        executable: true,
        ...(facts === undefined ? {} : { facts }),
        ...overrides,
    })
}

const REPO = 'nodestats-7fe7ee-backend'
const image = (repository, tag, facts = {}, overrides = {}) =>
    resource(
        'image',
        `${repository}:${tag}`,
        { repository, tag, pullable: false, createdAt: ago(10 * DAY), ...facts },
        overrides,
    )

const container = (name, facts = {}, overrides = {}) =>
    resource(
        'stoppedContainer',
        name,
        {
            image: 'app:latest',
            restartPolicy: 'no',
            exitCode: 0,
            finishedAt: ago(30 * DAY),
            writableBytes: 0,
            createdAt: ago(40 * DAY),
            ...facts,
        },
        overrides,
    )

const volume = (name, facts = {}, overrides = {}) =>
    resource(
        'volume',
        name,
        { driver: 'local', anonymous: false, usedBy: [], usedByRunning: 0, createdAt: ago(60 * DAY), ...facts },
        overrides,
    )

const assessAll = (resources, extra = {}) => assessCleanupInventory({ resources, ...extra }, { now: NOW })

function assessOne(resources, id, extra) {
    const assessment = assessAll(resources, extra).get(id)
    assert.ok(assessment, `no assessment for ${id}`)
    return assessment
}

const codes = (assessment) => assessment.reasons.map((reason) => reason.code)
const reasonOf = (assessment, code) => assessment.reasons.find((reason) => reason.code === code)

test('the ruleset is pinned and every rule code is a code of the table', () => {
    assert.equal(CLEANUP_RULESET, 1)
    assert.deepEqual(CLEANUP_RULE_CODES, [
        'regretted',
        'volumeOfLiveProject',
        'stoppedServiceOfLiveProject',
        'databaseVolume',
        'rollbackTag',
        'recentlyRan',
        'recentlyCreated',
        'previousRelease',
        'imageForStoredData',
        'usedByStoppedOnly',
        'crashedNotStopped',
        'noEvidence',
        'staleCache',
        'supersededBuild',
        'notRunRecently',
        'experimentTag',
        'oneOffContainer',
        'orphanedVolume',
        'orphanedProject',
    ])
})

test('the thresholds are the named constants of the plan', () => {
    assert.equal(CLEANUP_RECENT_MS, 24 * HOUR)
    assert.equal(CLEANUP_EXPERIMENT_MS, 7 * DAY)
    assert.equal(CLEANUP_CRASH_WINDOW_MS, 7 * DAY)
    assert.equal(CLEANUP_CACHE_STALE_MS, 14 * DAY)
    assert.equal(CLEANUP_CACHE_NEW_MS, 3 * DAY)
    assert.equal(CLEANUP_ORPHAN_MS, 30 * DAY)
    assert.equal(CLEANUP_LAST_RUN_RECENT_MS, 7 * DAY)
    assert.equal(CLEANUP_REGRET_WINDOW_MS, 48 * HOUR)
    assert.equal(CLEANUP_REGRET_COMPOSE_GRACE_MS, 5 * 60_000)
    assert.equal(CLEANUP_UNTICK_SUGGESTION_THRESHOLD, 3)
    assert.equal(CLEANUP_HISTORY_MAX_CHOICES_PER_NODE, 200)
    assert.equal(CLEANUP_ONE_OFF_MAX_WRITABLE_BYTES, 1024 * 1024)
})

test('worked example: rust:1-bookworm from Docker Hub is low, it can be pulled again', () => {
    const rust = image('rust', '1-bookworm', { pullable: true, createdAt: ago(60 * DAY), usedBy: [], usedByRunning: 0 })
    const assessment = assessOne([rust], rust.id)
    assert.equal(assessment.level, 'low')
    assert.equal(assessment.recoverability, 'repullable')
    assert.equal(assessment.recommended, true)
    assert.deepEqual(codes(assessment), ['repullable'])
    assert.equal(assessment.reasons[0].text, 'Can be pulled again from its registry')
})

test('worked example: an experiment tag with a newer build running is low', () => {
    const chart = image(REPO, 'chart-performance', { createdAt: ago(20 * DAY) })
    const authFix = image(REPO, 'auth-fix', { createdAt: ago(5 * DAY) }, { inUse: true })
    const rateLimit = image(REPO, 'rate-limit', { createdAt: ago(2 * DAY) })
    const repositories = [{ name: REPO, runningTags: ['auth-fix'], newestTag: 'rate-limit' }]
    const assessment = assessOne([chart, authFix, rateLimit], chart.id, { repositories })
    assert.equal(assessment.level, 'low')
    assert.equal(assessment.recommended, true)
    assert.equal(reasonOf(assessment, 'supersededBuild')?.direction, 'lower')
    assert.equal(reasonOf(assessment, 'previousRelease'), undefined, 'a newer build sits between it and the newest tag')
})

test('worked example: a tag before the running auth-fix is medium, the previous version of the running build', () => {
    const before = image(REPO, 'before-auth-fix', { createdAt: ago(10 * DAY) })
    const authFix = image(REPO, 'auth-fix', { createdAt: ago(5 * DAY) }, { inUse: true })
    const repositories = [{ name: REPO, runningTags: ['auth-fix'], newestTag: 'auth-fix' }]
    const assessment = assessOne([before, authFix], before.id, { repositories })
    assert.equal(assessment.level, 'medium')
    assert.equal(assessment.recommended, false)
    assert.equal(assessment.reasons[0].code, 'previousRelease')
    assert.equal(assessment.reasons[0].strength, 'fact')
    assert.equal(assessment.reasons[0].text, `Previous version of the running ${REPO}:auth-fix`)
    assert.equal(reasonOf(assessment, 'experimentTag'), undefined, 'a raising rule blocks lowering')
})

test('worked example: a rollback tag is high, a hint from the name', () => {
    const rollback = image('nodestats-rate-limit-backend', 'rollback', { createdAt: ago(30 * DAY) })
    const assessment = assessOne([rollback], rollback.id)
    assert.equal(assessment.level, 'high')
    assert.equal(assessment.recommended, false)
    assert.equal(assessment.reasons[0].code, 'rollbackTag')
    assert.equal(assessment.reasons[0].strength, 'hint')
    assert.equal(assessment.disruption, 'breaksRollback')
})

test('worked example: a prior release is medium, a name hint while the newer release sits between', () => {
    const prior = image('cardy-backend', 'prior-20261130', { createdAt: at('2026-11-30T09:12:00.000Z') })
    const release = image('cardy-backend', 'release-20261130', { createdAt: at('2026-11-30T18:00:00.000Z') })
    const local = image('cardy-backend', 'local', { createdAt: ago(2 * DAY) }, { inUse: true })
    const repositories = [{ name: 'cardy-backend', runningTags: ['local'], newestTag: 'local' }]
    const assessment = assessOne([prior, release, local], prior.id, { repositories })
    assert.equal(assessment.level, 'medium')
    assert.equal(assessment.reasons[0].code, 'previousRelease')
    assert.equal(assessment.reasons[0].strength, 'hint')
    assert.equal(
        assessment.reasons[0].text,
        'Tag name suggests an earlier release, and a newer tag of cardy-backend exists',
    )
})

test('worked example: a postgres image that wrote a database volume is medium, and the volume is high', () => {
    const pg = image('postgres', '16-alpine', { pullable: true, createdAt: ago(90 * DAY) })
    const data = volume('cardy_pgdata', { image: 'postgres:16-alpine', createdAt: ago(200 * DAY) })
    const resources = [pg, data]
    const pgAssessment = assessOne(resources, pg.id)
    assert.equal(pgAssessment.level, 'medium')
    assert.equal(
        reasonOf(pgAssessment, 'imageForStoredData')?.text,
        'Volume cardy_pgdata was written by this version; needed to read or upgrade it',
    )
    assert.equal(pgAssessment.recommended, false)
    const dataAssessment = assessOne(resources, data.id)
    assert.equal(dataAssessment.level, 'high')
    assert.equal(dataAssessment.reasons[0].code, 'databaseVolume')
    assert.equal(dataAssessment.reasons[0].strength, 'hint')
    assert.equal(dataAssessment.disruption, 'breaksService')
})

test('worked example: stopped containers of a running compose project with a restart policy are high', () => {
    const web = container('nodestats-prod-web-1', {
        composeProject: 'nodestats-prod',
        composeService: 'web',
        restartPolicy: 'unless-stopped',
        finishedAt: ago(2 * DAY),
        writableBytes: 0,
    })
    const projects = [{ name: 'nodestats-prod', running: 4, stopped: 1 }]
    const assessment = assessOne([web], web.id, { projects })
    assert.equal(assessment.level, 'high')
    assert.equal(assessment.reasons[0].code, 'stoppedServiceOfLiveProject')
    assert.equal(assessment.reasons[0].text, 'Part of compose project nodestats-prod, which is running')
    assert.equal(assessment.disruption, 'breaksService')

    const withoutProjects = assessOne([web], web.id)
    assert.equal(withoutProjects.level, 'high', 'the restart policy alone keeps it')
    assert.equal(withoutProjects.reasons[0].text, 'Has restart policy unless-stopped, so it is meant to run')
})

test('worked example: build cache unused for 41 days is safe, the reason is the last use', () => {
    const cache = resource('buildCache', 'abc123', {
        createdAt: ago(50 * DAY),
        lastUsedAt: ago(41 * DAY),
        usageCount: 3,
    })
    const assessment = assessOne([cache], cache.id)
    assert.equal(assessment.level, 'safe')
    assert.equal(assessment.recoverability, 'regenerable')
    assert.equal(assessment.recommended, true)
    assert.equal(assessment.reasons[0].code, 'staleCache')
    assert.equal(assessment.reasons[0].text, 'Not used by a build in 41 days')
    assert.equal(assessment.stillNeeded, 'unlikely')
})

test('a rule that needs a missing fact does not fire, and a missing fact never lowers', () => {
    const noPull = image('app', 'test-fix', { pullable: undefined, createdAt: ago(60 * DAY) })
    const assessment = assessOne([noPull], noPull.id)
    assert.equal(assessment.recoverability, 'unknown')
    assert.equal(assessment.level, 'medium')
    assert.equal(reasonOf(assessment, 'experimentTag'), undefined)

    const noWritable = container('app-one-off', { writableBytes: undefined, finishedAt: ago(30 * DAY) })
    const stopped = assessOne([noWritable], noWritable.id)
    assert.equal(stopped.recoverability, 'unknown')
    assert.equal(stopped.level, 'medium')
    assert.equal(reasonOf(stopped, 'oneOffContainer'), undefined)
})

test('v1 resources without facts get noEvidence, so an old agent is rated conservatively', () => {
    const resources = [
        resource('buildCache', 'old-cache'),
        resource('danglingLayer', 'sha256-dangling'),
        image('app', 'latest', undefined),
        resource('volume', 'scratch'),
        resource('stoppedContainer', 'old-run'),
    ].map((item) => ({ ...item, facts: undefined }))
    for (const item of resources) {
        const assessment = assessOne(resources, item.id)
        assert.equal(assessment.level, 'medium', item.id)
        assert.equal(assessment.recommended, false, item.id)
        assert.equal(assessment.reasons[0].code, 'noEvidence', item.id)
        assert.equal(assessment.reasons[0].text, 'Not enough information to rate this object')
        assert.equal(assessment.stillNeeded, 'unknown', item.id)
        assert.equal(assessment.disruption, 'unknown', item.id)
    }
})

test('a protected object is protected whatever the rules say, is not selectable and never recommended', () => {
    const kept = image('app', 'keep-me', { pullable: true, keep: true, createdAt: ago(60 * DAY) })
    const assessment = assessOne([kept], kept.id)
    assert.equal(assessment.level, 'protected')
    assert.equal(assessment.recommended, false)
    assert.equal(assessment.reasons[0].code, 'keepLabel')
    assert.equal(assessment.reasons[0].direction, 'protect')
    assert.equal(assessment.reasons[0].text, CLEANUP_PROTECTED_REASON)
    assert.equal(cleanupSelectionBlock(kept), CLEANUP_PROTECTED_REASON)

    const cache = resource('buildCache', 'kept-cache', {
        createdAt: ago(50 * DAY),
        lastUsedAt: ago(41 * DAY),
        keep: true,
    })
    const keptCache = assessOne([cache], cache.id)
    assert.equal(keptCache.level, 'protected')
    assert.equal(reasonOf(keptCache, 'staleCache'), undefined, 'lowering does not apply to a protected object')
})

test('objects that cannot be removed here are never recommended, whatever their level', () => {
    const busy = image('app', 'busy', { pullable: true, createdAt: ago(60 * DAY) }, { inUse: true })
    const busyAssessment = assessOne([busy], busy.id)
    assert.equal(busyAssessment.level, 'low')
    assert.equal(busyAssessment.recommended, false)
    assert.equal(cleanupSelectionBlock(busy), 'The object is in use')

    const claim = resource('unusedClaim', 'claim', { createdAt: ago(60 * DAY) }, { executable: false })
    assert.equal(assessOne([claim], claim.id).recommended, false)

    const journal = resource('systemLog', 'journald', undefined, { executable: false, estimatedBytes: undefined })
    const journalAssessment = assessOne([journal], journal.id)
    assert.equal(journalAssessment.level, 'medium')
    assert.equal(journalAssessment.recommended, false)
    assert.equal(journalAssessment.reasons[0].code, 'irrecoverable')
})

test('a volume is never below medium, even when every lowering rule fires', () => {
    const orphan = volume('a'.repeat(64), { anonymous: true, createdAt: ago(60 * DAY) })
    const assessment = assessOne([orphan], orphan.id)
    assert.equal(assessment.level, 'medium')
    assert.equal(assessment.reasons[0].code, 'orphanedVolume')
    assert.equal(assessment.reasons[0].direction, 'lower')
    assert.match(assessment.reasons[0].text, /stays medium/)
    assert.equal(assessment.recommended, false)
})

test('lowering moves the level one step at most', () => {
    const quiet = container('one-off-nothing-written', { writableBytes: 0 })
    assert.equal(assessOne([quiet], quiet.id).level, 'safe', 'low baseline, one step down')

    const small = container('one-off-little-written', { writableBytes: 4096 })
    const smallAssessment = assessOne([small], small.id)
    assert.equal(smallAssessment.recoverability, 'irrecoverable')
    assert.equal(smallAssessment.level, 'low', 'medium baseline, one step down, never two')
    assert.equal(
        reasonOf(smallAssessment, 'oneOffContainer')?.text,
        'Finished cleanly 30 days ago, almost nothing written',
    )

    const test1 = image('app', 'test-fix', { createdAt: ago(30 * DAY) })
    const v2 = image('app', 'v2', { createdAt: ago(20 * DAY) })
    const v3 = image('app', 'v3', { createdAt: ago(10 * DAY) }, { inUse: true })
    const v4 = image('app', 'v4', { createdAt: ago(5 * DAY) })
    const repositories = [{ name: 'app', runningTags: ['v3'], newestTag: 'v4' }]
    const both = assessOne([test1, v2, v3, v4], test1.id, { repositories })
    assert.equal(both.level, 'low', 'experiment and superseded both fire, still one step')
    assert.equal(reasonOf(both, 'experimentTag')?.direction, 'lower')
    assert.equal(reasonOf(both, 'supersededBuild')?.direction, 'lower')
})

test('a raising rule blocks every lowering rule', () => {
    const cache = resource('buildCache', 'busy-cache', {
        createdAt: ago(10 * DAY),
        lastUsedAt: ago(3 * HOUR),
        usageCount: 1,
    })
    const assessment = assessOne([cache], cache.id)
    assert.equal(assessment.level, 'medium')
    assert.equal(assessment.reasons[0].code, 'recentlyCreated')
    assert.equal(assessment.reasons[0].text, 'Last used 3 hours ago')
    assert.equal(reasonOf(assessment, 'staleCache'), undefined)
})

test('recently created is judged on the 24 hour threshold', () => {
    const young = resource('buildCache', 'young', { createdAt: ago(23 * HOUR) })
    const old = resource('buildCache', 'old', { createdAt: ago(25 * HOUR) })
    assert.equal(assessOne([young, old], young.id).level, 'medium')
    assert.equal(assessOne([young, old], old.id).level, 'safe')
})

test('a volume of a compose project that still has containers is high', () => {
    const data = volume('shop_db', { composeProject: 'shop', composeService: 'db', createdAt: ago(5 * DAY) })
    const projects = [{ name: 'shop', running: 0, stopped: 2 }]
    const assessment = assessOne([data], data.id, { projects })
    assert.equal(assessment.level, 'high')
    assert.equal(assessment.reasons[0].code, 'volumeOfLiveProject')
    assert.equal(assessment.reasons[0].text, 'Belongs to compose project shop, which still has containers')
    assert.equal(assessment.stillNeeded, 'likely')
    assert.equal(assessment.disruption, 'breaksService')
})

test('an orphaned compose project lowers its volumes, but a volume still stays medium', () => {
    const data = volume('old-demo_cache', { composeProject: 'old-demo', createdAt: ago(60 * DAY) })
    const projects = [{ name: 'old-demo', running: 0, stopped: 0 }]
    const assessment = assessOne([data], data.id, { projects })
    assert.equal(assessment.level, 'medium')
    assert.equal(reasonOf(assessment, 'orphanedProject')?.direction, 'lower')
    assert.equal(
        reasonOf(assessment, 'orphanedProject')?.text,
        'Compose project old-demo has no containers left; its newest object was changed 2 months ago',
    )

    const unknown = assessOne([data], data.id)
    assert.equal(
        reasonOf(unknown, 'orphanedProject'),
        undefined,
        'without the project list nothing proves it is orphaned',
    )
})

test('a project list at its bound may be cut short, so a missing project proves nothing', () => {
    const data = volume('old-demo_cache', { composeProject: 'old-demo', createdAt: ago(60 * DAY) })
    const full = Array.from({ length: 100 }, (_, index) => ({ name: `project-${index}`, running: 0, stopped: 0 }))
    const assessment = assessOne([data], data.id, { projects: full })
    assert.equal(reasonOf(assessment, 'orphanedProject'), undefined)
})

test('a database name in an anonymous volume name does not count, a hex id is not a name', () => {
    const hexWithDb = volume(`db${'0'.repeat(62)}`, { anonymous: true, createdAt: ago(5 * DAY) })
    const assessment = assessOne([hexWithDb], hexWithDb.id)
    assert.equal(reasonOf(assessment, 'databaseVolume'), undefined)
    assert.equal(assessment.level, 'medium')
})

test('database words count only as whole words of the name, not as any substring', () => {
    const named = (name) => {
        const subject = volume(name, { createdAt: ago(40 * DAY) })
        return reasonOf(assessOne([subject], subject.id), 'databaseVolume') !== undefined
    }
    for (const name of ['wagetrackr-dev_virus-scanner-data', 'feedback-cache', 'frontend-next-cache', 'metadata'])
        assert.equal(named(name), false, name)
    for (const name of ['shop_pgdata', 'cardy_postgres-data', 'app-db', 'influxdb-storage', 'mysql_data', 'redis'])
        assert.equal(named(name), true, name)
})

test('an image that only stopped containers use is medium, and the reason names the container', () => {
    const app = image('app', 'stopped-user', {
        createdAt: ago(3 * DAY),
        usedBy: ['docker/local/_/stoppedContainer/old-demo-web-1'],
        usedByRunning: 0,
    })
    const assessment = assessOne([app], app.id)
    assert.equal(assessment.level, 'medium')
    assert.equal(reasonOf(assessment, 'usedByStoppedOnly')?.text, 'Only used by stopped container old-demo-web-1')
    assert.equal(assessment.disruption, 'restartCost')
})

test('a container that exited with an error recently is medium, an old one is not', () => {
    const crashed = container('crashed', { exitCode: 137, finishedAt: ago(2 * DAY), writableBytes: 0 })
    const assessment = assessOne([crashed], crashed.id)
    assert.equal(assessment.level, 'medium')
    assert.equal(assessment.reasons[0].text, 'Exited with an error 2 days ago; its logs go with it')

    const longAgo = container('crashed-long-ago', {
        exitCode: 137,
        finishedAt: ago(CLEANUP_CRASH_WINDOW_MS + DAY),
        writableBytes: 0,
    })
    assert.equal(reasonOf(assessOne([longAgo], longAgo.id), 'crashedNotStopped'), undefined)
})

test('a previous release is only named by its tag when a newer tag exists', () => {
    const lonely = image('app', 'prior-1', { createdAt: ago(20 * DAY) })
    assert.equal(reasonOf(assessOne([lonely], lonely.id), 'previousRelease'), undefined)
})

test('an image of a local build that is superseded by two newer builds, one in use, is low', () => {
    const old = image('app', 'build-1', { createdAt: ago(40 * DAY) })
    const mid = image('app', 'build-2', { createdAt: ago(30 * DAY) }, { inUse: true })
    const newer = image('app', 'build-3', { createdAt: ago(20 * DAY) })
    const assessment = assessOne([old, mid, newer], old.id)
    assert.equal(assessment.level, 'low')
    assert.equal(reasonOf(assessment, 'supersededBuild')?.text, '2 newer builds of this image exist, build-2 is in use')
})

test('a one-off container that exited cleanly and wrote nothing is safe', () => {
    const oneOff = container('one-off', {
        exitCode: 0,
        finishedAt: ago(21 * DAY),
        writableBytes: 0,
        restartPolicy: 'no',
    })
    const assessment = assessOne([oneOff], oneOff.id)
    assert.equal(assessment.level, 'safe')
    assert.equal(assessment.reasons[0].text, 'Finished cleanly 21 days ago, nothing written')
    assert.equal(assessment.recommended, true)
})

test('every assessment is a valid contract value, with a reason, short texts and strongest reasons first', () => {
    const resources = [
        image(REPO, 'before-auth-fix', {
            createdAt: ago(10 * DAY),
            usedBy: ['docker/local/_/stoppedContainer/x'],
            usedByRunning: 0,
        }),
        image(REPO, 'auth-fix', { createdAt: ago(5 * DAY) }, { inUse: true }),
        image(REPO, 'auth-fix-test', { createdAt: ago(9 * DAY) }),
        volume(`pg${'x'.repeat(10)}_data_db`, {
            image: 'postgres:16',
            composeProject: 'shop',
            createdAt: ago(60 * DAY),
        }),
        container('crash', { exitCode: 1, finishedAt: ago(DAY), writableBytes: 0, composeProject: 'shop' }),
    ]
    const repositories = [{ name: REPO, runningTags: ['auth-fix'], newestTag: 'auth-fix' }]
    const projects = [{ name: 'shop', running: 1, stopped: 1 }]
    const all = assessAll(resources, { repositories, projects })
    assert.equal(all.size, resources.length)
    const rank = { protect: 0, raise: 1, lower: 2, baseline: 3 }
    for (const [id, assessment] of all) {
        assert.doesNotThrow(() => CleanupAssessmentSchema.parse(assessment), id)
        assert.ok(assessment.reasons.length >= 1, id)
        assert.ok(assessment.reasons.length <= 12, id)
        assert.equal(assessment.ruleset, 1)
        for (const reason of assessment.reasons) assert.ok(reason.text.length > 0 && reason.text.length <= 200, id)
        const ranks = assessment.reasons.map((reason) => rank[reason.direction])
        assert.deepEqual(
            [...ranks].sort((a, b) => a - b),
            ranks,
            `${id} reasons out of order`,
        )
        assert.equal(assessment.reasons.at(-1).direction, 'baseline', id)
    }
})

test('the same inventory always gives the same assessment, and a long name is clipped to the contract', () => {
    // A name of 190 characters is the longest a contract id can carry, and the reason that names it is longer.
    const longProject = 'p'.repeat(190)
    const data = volume('x'.repeat(100), { composeProject: longProject, createdAt: ago(60 * DAY) })
    const resources = [data, image(REPO, 'latest', { pullable: true })]
    const projects = [{ name: longProject, running: 0, stopped: 0 }]
    const first = assessAll(resources, { projects })
    const second = assessAll(resources, { projects })
    assert.deepEqual([...first.entries()], [...second.entries()])
    const named = first.get(data.id)
    const orphan = named.reasons.find((reason) => reason.code === 'orphanedProject')
    assert.ok(orphan, 'the orphaned project is named')
    assert.equal(orphan.text.length, 200)
    assert.ok(orphan.text.endsWith('…'))
    assert.ok(named.reasons.every((reason) => reason.text.length <= 200))
})

test('the protected blocked reason is the server words for a refused selection', () => {
    assert.equal(CLEANUP_PROTECTED_REASON, 'Protected by the label nodestats.cleanup=keep')
    const kept = resource('volume', 'kept', { keep: true, createdAt: ago(DAY) })
    assert.equal(cleanupSelectionBlock(kept), CLEANUP_PROTECTED_REASON)
    const plain = resource('volume', 'plain', { createdAt: ago(DAY) })
    assert.equal(cleanupSelectionBlock(plain), null)
})

test('exact user pins protect matching objects with reason Pinned by user and block lowering', () => {
    const cache = resource('buildCache', 'old-cache', {
        createdAt: ago(50 * DAY),
        lastUsedAt: ago(41 * DAY),
    })
    const other = resource('buildCache', 'other-cache', {
        createdAt: ago(50 * DAY),
        lastUsedAt: ago(41 * DAY),
    })
    const pin = { id: '11111111-1111-4111-8111-111111111111', kind: 'item', value: cache.id }
    const assessments = assessCleanupInventory({ resources: [cache, other] }, { now: NOW, protections: [pin] })
    const pinned = assessments.get(cache.id)
    assert.equal(pinned.level, 'protected')
    assert.equal(pinned.recommended, false)
    assert.equal(pinned.reasons[0].code, 'userPin')
    assert.equal(pinned.reasons[0].direction, 'protect')
    assert.equal(pinned.reasons[0].text, 'Pinned by user')
    assert.equal(reasonOf(pinned, 'staleCache'), undefined)
    assert.equal(cleanupSelectionBlock(cache, [pin]), 'Pinned by user')
    assert.equal(cleanupIsProtected(cache, [pin]), true)
    assert.deepEqual(matchCleanupProtection(cache, [pin]), {
        source: 'pin',
        code: 'userPin',
        reason: 'Pinned by user',
        protectionId: pin.id,
    })

    const unpinned = assessments.get(other.id)
    assert.equal(unpinned.level, 'safe')
    assert.equal(unpinned.recommended, true)
    assert.equal(cleanupSelectionBlock(other, [pin]), null)
})

test('imageRepository pattern pins protect every image of a repository, including v1 images without facts', () => {
    const v2 = image('api', 'v2', { pullable: true, createdAt: ago(60 * DAY) })
    const v1 = resource('image', 'api:latest', undefined)
    const other = image('worker', 'latest', { pullable: true, createdAt: ago(60 * DAY) })
    const pattern = { id: '22222222-2222-4222-8222-222222222222', kind: 'imageRepository', value: 'api' }
    assert.equal(cleanupImageRepository(v2), 'api')
    assert.equal(cleanupImageRepository(v1), 'api')
    assert.equal(cleanupImageRepository(resource('volume', 'api')), null)

    const assessments = assessCleanupInventory({ resources: [v2, v1, other] }, { now: NOW, protections: [pattern] })
    for (const target of [v2, v1]) {
        const result = assessments.get(target.id)
        assert.equal(result.level, 'protected', target.id)
        assert.equal(result.recommended, false, target.id)
        assert.equal(result.reasons[0].code, 'userPattern', target.id)
        assert.equal(result.reasons[0].text, 'Protected by pattern: every image of api', target.id)
        assert.equal(cleanupSelectionBlock(target, [pattern]), 'Protected by pattern: every image of api')
    }
    assert.equal(assessments.get(other.id).level, 'low')
    assert.equal(assessments.get(other.id).recommended, true)
})

test('composeProjectVolume pattern pins protect only volumes of that compose project', () => {
    const vol = volume('shop_data', { composeProject: 'shop', createdAt: ago(60 * DAY) })
    const otherVol = volume('blog_data', { composeProject: 'blog', createdAt: ago(60 * DAY) })
    const ctr = container('shop-web-1', { composeProject: 'shop', writableBytes: 0, finishedAt: ago(30 * DAY) })
    const pattern = { id: '33333333-3333-4333-8333-333333333333', kind: 'composeProjectVolume', value: 'shop' }
    const assessments = assessCleanupInventory(
        { resources: [vol, otherVol, ctr] },
        { now: NOW, protections: [pattern] },
    )
    assert.equal(assessments.get(vol.id).level, 'protected')
    assert.equal(assessments.get(vol.id).reasons[0].text, 'Protected by pattern: every volume of project shop')
    assert.equal(assessments.get(otherVol.id).level, 'medium')
    assert.notEqual(assessments.get(ctr.id).level, 'protected')
})

test('multiple protections stack ordered pin, pattern, label', () => {
    const kept = image('api', 'keep', { pullable: true, keep: true, createdAt: ago(60 * DAY) })
    const protections = [
        { id: '22222222-2222-4222-8222-222222222222', kind: 'imageRepository', value: 'api' },
        { id: '11111111-1111-4111-8111-111111111111', kind: 'item', value: kept.id },
    ]
    const matches = matchCleanupProtections(kept, protections)
    assert.deepEqual(
        matches.map((match) => match.source),
        ['pin', 'pattern', 'label'],
    )
    const [assessment] = [...assessCleanupInventory({ resources: [kept] }, { now: NOW, protections }).values()]
    assert.deepEqual(
        assessment.reasons.slice(0, 3).map((reason) => reason.code),
        ['userPin', 'userPattern', 'keepLabel'],
    )
})

test('protection input and refusal schemas validate contract shapes', () => {
    const id = 'docker/local/_/image/api:latest'
    assert.equal(CleanupProtectionInputSchema.safeParse({ kind: 'item', value: id, label: 'api:latest' }).success, true)
    assert.equal(CleanupProtectionInputSchema.safeParse({ kind: 'item', value: 'not-an-id' }).success, false)
    assert.equal(CleanupProtectionInputSchema.safeParse({ kind: 'imageRepository', value: 'api' }).success, true)
    assert.equal(CleanupProtectionInputSchema.safeParse({ kind: 'composeProjectVolume', value: 'shop' }).success, true)
    assert.equal(
        CleanupProtectionInputSchema.safeParse({ kind: 'imageRepository', value: 'api', extra: true }).success,
        false,
    )
    assert.equal(
        CleanupProtectedRefusalSchema.safeParse({
            code: 'PROTECTED',
            message: 'Protected',
            protectedIds: [id],
            items: [
                { id, source: 'pin', reason: 'Pinned by user', protectionId: '11111111-1111-4111-8111-111111111111' },
            ],
        }).success,
        true,
    )
})

test('observation and regret key helpers match repo:tag images and volumes and skip untagged images', () => {
    const img = image('rust', '1-bookworm', { pullable: true })
    assert.equal(cleanupImageRef(img), 'rust:1-bookworm')
    assert.deepEqual(cleanupObservationKeys(img), ['image:rust:1-bookworm', `id:${img.id}`])
    assert.deepEqual(cleanupRegretKey(img), { kind: 'image', pattern: 'rust:1-bookworm' })

    const untagged = image('<none>', '<none>', { pullable: false })
    assert.equal(cleanupImageRef(untagged), null)
    assert.equal(cleanupRegretKey(untagged), null)

    const vol = resource('volume', 'shop_cache', { createdAt: ago(20 * DAY) })
    assert.deepEqual(cleanupObservationKeys(vol), ['volume:shop_cache', `id:${vol.id}`])
    assert.deepEqual(cleanupRegretKey(vol), { kind: 'volume', pattern: 'shop_cache' })

    const ctr = container('old-worker', { createdAt: ago(20 * DAY) })
    assert.deepEqual(cleanupObservationKeys(ctr), ['container:old-worker', `id:${ctr.id}`])
    assert.equal(cleanupRegretKey(ctr), null)
})

test('lastSeenRunning raises recent runs and lowers objects with no run across kept history', () => {
    const pullable = image('rust', '1-bookworm', { pullable: true, createdAt: ago(30 * DAY) })
    const localImg = image('my-app', 'old', { pullable: false, createdAt: ago(30 * DAY) })
    const vol = resource('volume', 'plain_cache', { createdAt: ago(40 * DAY) })

    // Recent run (3 days ago) raises pullable image from low -> medium and stillNeeded -> likely
    const recentMap = assessCleanupInventory(
        { resources: [pullable, localImg, vol] },
        {
            now: NOW,
            lastSeenRunning: new Map([
                ['image:rust:1-bookworm', NOW - 3 * DAY],
                ['volume:plain_cache', NOW - 2 * DAY],
            ]),
            historySince: NOW - 30 * DAY,
        },
    )
    const recentPullable = recentMap.get(pullable.id)
    assert.equal(recentPullable.level, 'medium')
    assert.equal(recentPullable.stillNeeded, 'likely')
    assert.equal(recentPullable.recommended, false)
    assert.equal(reasonOf(recentPullable, 'recentlyRan')?.text, 'Image rust:1-bookworm last ran here 3 days ago')

    // No run observed across 30 days lowers pullable low -> safe, local medium -> low, volume stays medium!
    const oldMap = assessCleanupInventory(
        { resources: [pullable, localImg, vol] },
        {
            now: NOW,
            lastSeenRunning: { 'image:rust:1-bookworm': NOW - 20 * DAY },
            historySince: NOW - 30 * DAY,
        },
    )
    const oldPullable = oldMap.get(pullable.id)
    assert.equal(oldPullable.level, 'safe')
    assert.equal(oldPullable.stillNeeded, 'unlikely')
    assert.equal(oldPullable.recommended, true)
    assert.equal(reasonOf(oldPullable, 'notRunRecently')?.text, 'Last seen running here 20 days ago')

    const neverLocal = oldMap.get(localImg.id)
    assert.equal(neverLocal.level, 'low')
    assert.equal(neverLocal.stillNeeded, 'unlikely')
    assert.equal(neverLocal.recommended, true)
    assert.equal(reasonOf(neverLocal, 'notRunRecently')?.text, 'Not seen running here in the last 30 days')

    const neverVol = oldMap.get(vol.id)
    assert.equal(neverVol.level, 'medium', 'volume never drops below medium')
    assert.equal(neverVol.stillNeeded, 'unlikely')
    assert.equal(neverVol.recommended, false)

    // Without enough history (< 7 days) missing observations do NOT lower anything
    const shortHistory = assessCleanupInventory(
        { resources: [pullable, localImg] },
        { now: NOW, lastSeenRunning: {}, historySince: NOW - 2 * DAY },
    )
    assert.equal(shortHistory.get(pullable.id).level, 'low')
    assert.equal(codes(shortHistory.get(pullable.id)).includes('notRunRecently'), false)
    assert.equal(shortHistory.get(localImg.id).level, 'medium')
})

test('regrets prevent recommendations and explain which object was restored after cleanup', () => {
    const pullable = image('rust', '1-bookworm', { pullable: true, createdAt: ago(30 * DAY) })
    const vol = resource('volume', 'shop_cache', { createdAt: ago(40 * DAY) })
    const other = image('alpine', '3.20', { pullable: true, createdAt: ago(30 * DAY) })

    const result = assessCleanupInventory(
        { resources: [pullable, vol, other] },
        {
            now: NOW,
            historySince: NOW - 30 * DAY,
            regrets: [
                {
                    kind: 'image',
                    pattern: 'rust:1-bookworm',
                    displayName: 'rust:1-bookworm',
                    count: 1,
                    reappearedAt: NOW - 2 * HOUR,
                },
                {
                    kind: 'volume',
                    pattern: 'shop_cache',
                    displayName: 'shop_cache',
                    count: 2,
                    reappearedAt: NOW - HOUR,
                },
            ],
        },
    )

    const regrettedImg = result.get(pullable.id)
    assert.equal(regrettedImg.level, 'medium')
    assert.equal(regrettedImg.recommended, false)
    assert.equal(regrettedImg.stillNeeded, 'likely')
    assert.equal(regrettedImg.reasons[0].code, 'regretted')
    assert.equal(regrettedImg.reasons[0].text, 'You restored rust:1-bookworm after the last cleanup')

    const regrettedVol = result.get(vol.id)
    assert.equal(regrettedVol.level, 'medium')
    assert.equal(regrettedVol.recommended, false)
    assert.equal(regrettedVol.reasons[0].code, 'regretted')
    assert.equal(regrettedVol.reasons[0].text, 'You restored shop_cache after the last cleanup')

    const unaffected = result.get(other.id)
    assert.equal(unaffected.level, 'safe')
    assert.equal(unaffected.recommended, true)
})

test('choice and suggestion schemas validate strict inputs and bounds', () => {
    assert.equal(
        CleanupChoiceInputSchema.safeParse({
            kind: 'item',
            value: 'docker/local/_/image/rust:1-bookworm',
            label: 'rust:1-bookworm',
        }).success,
        true,
    )
    assert.equal(CleanupChoiceInputSchema.safeParse({ kind: 'item', value: 'bad-id' }).success, false)
    assert.equal(
        CleanupChoiceInputSchema.safeParse({ kind: 'imageRepository', value: 'rust', extra: true }).success,
        false,
    )
    assert.equal(
        CleanupPinSuggestionListSchema.safeParse({
            suggestions: [
                {
                    id: '11111111-1111-4111-8111-111111111111',
                    kind: 'item',
                    value: 'docker/local/_/image/rust:1-bookworm',
                    label: 'rust:1-bookworm',
                    untickCount: 3,
                    lastUntickedAt: ago(HOUR),
                },
            ],
        }).success,
        true,
    )
})

test('CLEANUP_BUNDLES_FEATURE and dependency ordering sort stopped containers, images, volumes, then build cache', () => {
    assert.equal(CLEANUP_BUNDLES_FEATURE, 'cleanupBundles.v1')
    assert.ok(cleanupExecutionOrder('stoppedContainer') < cleanupExecutionOrder('image'))
    assert.equal(cleanupExecutionOrder('image'), cleanupExecutionOrder('danglingLayer'))
    assert.ok(cleanupExecutionOrder('image') < cleanupExecutionOrder('volume'))
    assert.ok(cleanupExecutionOrder('volume') < cleanupExecutionOrder('buildCache'))

    const items = [
        { id: 'cache-1', kind: 'buildCache' },
        { id: 'vol-1', kind: 'volume' },
        { id: 'img-1', kind: 'image' },
        { id: 'cache-2', kind: 'buildCache' },
        { id: 'ctr-1', kind: 'stoppedContainer' },
        { id: 'vol-2', kind: 'volume' },
        { id: 'dl-1', kind: 'danglingLayer' },
        { id: 'ctr-2', kind: 'stoppedContainer' },
    ]
    assert.deepEqual(
        sortCleanupItemsByDependency(items).map((entry) => entry.id),
        ['ctr-1', 'ctr-2', 'img-1', 'dl-1', 'vol-1', 'vol-2', 'cache-1', 'cache-2'],
    )
})

test('bundles group single-container exclusive images and volumes with max risk level and reclaimable bytes', () => {
    const ctr = resource(
        'stoppedContainer',
        'old-web-1',
        {
            writableBytes: 0,
            restartPolicy: 'no',
            exitCode: 0,
            finishedAt: ago(14 * DAY),
            createdAt: ago(30 * DAY),
        },
        { estimatedBytes: 1000 },
    )
    const img = resource(
        'image',
        'old-web:dev',
        {
            repository: 'old-web',
            tag: 'dev',
            pullable: true,
            usedBy: [ctr.id],
            usedByRunning: 0,
            createdAt: ago(30 * DAY),
        },
        { inUse: true, estimatedBytes: 500 },
    )
    const vol = resource(
        'volume',
        'old-web_pgdata',
        {
            image: 'postgres:16',
            usedBy: [ctr.id],
            usedByRunning: 0,
            createdAt: ago(30 * DAY),
        },
        { inUse: true, estimatedBytes: 700 },
    )
    const runningHeld = resource(
        'image',
        'live:1',
        {
            repository: 'live',
            tag: '1',
            pullable: true,
            usedBy: [ctr.id],
            usedByRunning: 1,
            createdAt: ago(30 * DAY),
        },
        { inUse: true, estimatedBytes: 999 },
    )
    const resources = [ctr, img, vol, runningHeld]
    const assessments = assessCleanupInventory({ resources }, { now: NOW })
    assert.equal(assessments.get(ctr.id).bundleId, ctr.id)
    assert.equal(assessments.get(img.id).bundleId, ctr.id)
    assert.equal(assessments.get(vol.id).bundleId, ctr.id)
    assert.equal(assessments.get(runningHeld.id).bundleId, null)

    const bundles = computeCleanupBundles(resources, assessments)
    assert.equal(bundles.length, 1)
    assert.equal(CleanupBundleSchema.safeParse(bundles[0]).success, true)
    assert.deepEqual(bundles[0], {
        bundleId: ctr.id,
        containerId: ctr.id,
        containerName: ctr.name,
        memberIds: [ctr.id, img.id, vol.id],
        reclaimableBytes: 1000 + 500 + 700,
        level: 'high',
    })
})

test('multi-holder objects are selectable only with all holders and do not attach to a single bundleId', () => {
    const c1 = resource('stoppedContainer', 'c1', { createdAt: ago(30 * DAY), writableBytes: 0, restartPolicy: 'no' })
    const c2 = resource('stoppedContainer', 'c2', { createdAt: ago(30 * DAY), writableBytes: 0, restartPolicy: 'no' })
    const sharedImg = resource(
        'image',
        'shared:1',
        { repository: 'shared', tag: '1', pullable: true, usedBy: [c1.id, c2.id], usedByRunning: 0 },
        { inUse: true },
    )
    const resources = [c1, c2, sharedImg]
    const byId = new Map(resources.map((entry) => [entry.id, entry]))
    const assessments = assessCleanupInventory({ resources }, { now: NOW })
    assert.equal(assessments.get(sharedImg.id).bundleId, null)
    assert.equal(computeCleanupBundles(resources, assessments).length, 0)
    assert.deepEqual(cleanupBundleHolders(sharedImg, byId), [c1.id, c2.id])
    assert.deepEqual(cleanupMissingBundleHolders(sharedImg, new Set([c1.id]), byId), [c2.id])
    assert.deepEqual(cleanupMissingBundleHolders(sharedImg, new Set([c1.id, c2.id]), byId), [])
    assert.equal(cleanupBundleSelectionBlock(sharedImg, byId, [], false), 'The object is in use')
    assert.equal(cleanupBundleSelectionBlock(sharedImg, byId, [], true), null)

    // Protection on one holder blocks the dependent image even when bundles are supported
    const pinned = [{ id: '11111111-1111-4111-8111-111111111111', kind: 'item', value: c2.id }]
    assert.equal(cleanupBundleSelectionBlock(sharedImg, byId, pinned, true), 'Held by protected stopped container c2')
})
