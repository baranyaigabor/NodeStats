import {
    cleanupBlockedReason,
    cleanupExecutionOrder,
    type CleanupAssessment,
    type CleanupBundle,
    type CleanupInventoryResource,
    type CleanupProtection,
    type CleanupProtectionSource,
    type CleanupRegretKind,
    type CleanupRiskLevel,
} from './monitor-cleanup.js'
import {
    CLEANUP_FACTS_MAX_GROUPS,
    type CleanupProjectFacts,
    type CleanupRepositoryFacts,
    type CleanupResourceFacts,
    type CleanupResourceKind,
} from './sections/workloads.js'

/**
 * Risk assessment of the cleanup inventory, ruleset 1 of `docs/plans/smart-cleanup.md`. Pure and deterministic: the same
 * inventory gives the same assessment on the server, in the browser and in the desktop app. The agent reports facts,
 * this file decides what they mean, so a rule change is one diff in the table below and its tests.
 */

/** Version of the rule table in this file. Every assessment carries it. */
export const CLEANUP_RULESET = 1

/** The reason shown for an object that carries the label `nodestats.cleanup=keep`. */
export const CLEANUP_PROTECTED_REASON = 'Protected by the label nodestats.cleanup=keep'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

/** An object created or last used this recently is kept, whatever its kind. */
export const CLEANUP_RECENT_MS = DAY_MS
/** Experiment tags and one-off containers count only when they are at least this old. */
export const CLEANUP_EXPERIMENT_MS = 7 * DAY_MS
/** A container that exited with an error this recently keeps its logs in the rating. */
export const CLEANUP_CRASH_WINDOW_MS = 7 * DAY_MS
/** Build cache that no build used for this long is stale. */
export const CLEANUP_CACHE_STALE_MS = 14 * DAY_MS
/** Build cache used once and created longer ago than this is stale. */
export const CLEANUP_CACHE_NEW_MS = 3 * DAY_MS
/** Anonymous volumes and compose projects without containers are orphaned after this long. */
export const CLEANUP_ORPHAN_MS = 30 * DAY_MS
/** Objects observed running within this window are treated as recently used. */
export const CLEANUP_LAST_RUN_RECENT_MS = 7 * DAY_MS
/** A one-off container that wrote less than this to its writable layer is cheap to recreate. */
export const CLEANUP_ONE_OFF_MAX_WRITABLE_BYTES = 1024 * 1024

const MAX_REASON_LENGTH = 200

/** Tags that name a rollback point. Matched as whole words, so `unstable` and `reproduction` do not count. */
const ROLLBACK_TAG = /(?<![a-z])(rollback|backup|stable|prod|production|last-known-good)(?![a-z])/i
/** Tags that name an earlier release: `prior-*`, `release-*` and a plain `v<semver>`. */
const PRIOR_RELEASE_TAG = /^(prior|release)-|^v\d+(\.\d+){0,2}$/i
/** Tags that name a temporary build: whole words `tmp`, `test`, `wip`, `dev`, `debug`, and branch names `feat-*`, `fix-*`, `*-fix`. */
const EXPERIMENT_TAG = /(?<![a-z])(tmp|test|wip|dev|debug)(?![a-z])|^(feat|fix)-|-fix$/i
/** A volume name that is a 64 character hex id: Docker's anonymous volume. */
const ANONYMOUS_NAME = /^[0-9a-f]{64}$/
/**
 * Words that mark a volume as database data. They are matched as whole words of the name, the compose labels and the
 * image (split at every character that is not a letter or digit), so `virus-scanner-data` or `feedback` are not databases.
 * A plain `data` is too common to count; `pgdata`, `dbdata` and words ending in `db` (`influxdb`, `mongodb`) do.
 */
const DATABASE_WORDS = new Set([
    'postgres',
    'postgresql',
    'pg',
    'pgdata',
    'mysql',
    'mariadb',
    'mongo',
    'redis',
    'valkey',
    'clickhouse',
    'elastic',
    'elasticsearch',
    'opensearch',
    'sqlite',
    'db',
    'dbdata',
    'database',
])

type RiskLevel = Exclude<CleanupRiskLevel, 'protected'>
type Recoverability = CleanupAssessment['recoverability']
type StillNeeded = CleanupAssessment['stillNeeded']
type Disruption = CleanupAssessment['disruption']
type Strength = CleanupAssessment['reasons'][number]['strength']
type Direction = CleanupAssessment['reasons'][number]['direction']

/** What the assessment reads: the inventory of a node, with the compose projects and image repositories of version 2. */
export type CleanupAssessmentInput = {
    resources: readonly CleanupInventoryResource[]
    projects?: readonly CleanupProjectFacts[] | null
    repositories?: readonly CleanupRepositoryFacts[] | null
}

/** Recorded regret for a pattern that reappeared after cleanup. */
export type CleanupRegretEntry = {
    kind: CleanupRegretKind
    /** `repository:tag` for images, or volume name for volumes. */
    pattern: string
    /** Human-readable name for the reason sentence. */
    displayName?: string | null
    /** Number of times this pattern was restored after cleanup. */
    count?: number
    /** Epoch ms when it last reappeared. */
    reappearedAt: number
}

/** What only the caller knows. The time is epoch milliseconds, so every age is computed from one clock. */
export type CleanupAssessmentContext = {
    now: number
    protections?: readonly CleanupProtectionRule[]
    /** Map or record of last-seen-running timestamps (epoch ms), keyed by canonical observation key. */
    lastSeenRunning?: ReadonlyMap<string, number> | Readonly<Record<string, number>>
    /** Oldest timestamp (epoch ms) covered by kept observation history on this node. */
    historySince?: number | null
    /** Recorded regrets for this node; matching objects are never recommended. */
    regrets?: readonly CleanupRegretEntry[]
}

/** Minimal protection rule shape used for matching inventory objects. */
export type CleanupProtectionRule = Pick<CleanupProtection, 'id' | 'kind' | 'value'>

/** Details of why an object is protected. */
export type CleanupProtectionMatch = {
    source: CleanupProtectionSource
    code: 'userPin' | 'userPattern' | 'keepLabel'
    reason: string
    protectionId: string | null
}

const LEVELS_BY_RISK: readonly RiskLevel[] = ['safe', 'low', 'medium', 'high']

function riskIndex(level: RiskLevel): number {
    return LEVELS_BY_RISK.indexOf(level)
}

function maxLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
    return riskIndex(a) >= riskIndex(b) ? a : b
}

function stepDown(level: RiskLevel): RiskLevel {
    return LEVELS_BY_RISK[Math.max(0, riskIndex(level) - 1)] ?? 'safe'
}

/**
 * Extracts the image repository name of an image resource, falling back to parsing `resource.name` when the
 * agent did not send `facts.repository` (for example section version 1).
 * @param resource The inventory object.
 */
export function cleanupImageRepository(
    resource: Pick<CleanupInventoryResource, 'kind' | 'name' | 'facts'>,
): string | null {
    if (resource.kind !== 'image') return null
    if (resource.facts?.repository) return resource.facts.repository
    return parseReference(resource.name).repository || null
}

/**
 * Extracts the `repository:tag` reference of an image resource, returning `null` for non-images or untagged
 * (`<none>`) images so regret and last-seen-running keys never collide across unrelated images.
 * @param resource The inventory object.
 */
export function cleanupImageRef(resource: Pick<CleanupInventoryResource, 'kind' | 'name' | 'facts'>): string | null {
    if (resource.kind !== 'image') return null
    const repository = resource.facts?.repository
    const tag = resource.facts?.tag
    if (repository && tag) {
        if (repository === '<none>' || tag === '<none>') return null
        return `${repository}:${tag}`
    }
    const parsed = parseReference(resource.name)
    if (!parsed.repository || !parsed.tag || parsed.repository === '<none>' || parsed.tag === '<none>') return null
    return `${parsed.repository}:${parsed.tag}`
}

/**
 * Returns the canonical observation keys used to match `lastSeenRunning` entries for a resource, ordered from
 * most specific to fallback.
 * @param resource The inventory object.
 */
export function cleanupObservationKeys(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'instance' | 'facts'>,
): string[] {
    const keys: string[] = []
    if (resource.kind === 'image') {
        const ref = cleanupImageRef(resource)
        if (ref) keys.push(`image:${ref}`)
        keys.push(`id:${resource.id}`)
    } else if (resource.kind === 'volume') {
        if (resource.name) keys.push(`volume:${resource.name}`)
        keys.push(`id:${resource.id}`)
    } else if (resource.kind === 'stoppedContainer') {
        if (resource.name) keys.push(`container:${resource.name}`)
        keys.push(`id:${resource.id}`)
    }
    return keys
}

/**
 * Returns the regret matching key for a resource (`repository:tag` for images, volume name for volumes), or
 * `null` when the object kind or name cannot be matched safely across cleanups.
 * @param resource The inventory object.
 */
export function cleanupRegretKey(
    resource: Pick<CleanupInventoryResource, 'kind' | 'name' | 'facts'>,
): { kind: CleanupRegretKind; pattern: string } | null {
    if (resource.kind === 'image') {
        const ref = cleanupImageRef(resource)
        return ref ? { kind: 'image', pattern: ref } : null
    }
    if (resource.kind === 'volume') {
        const name = resource.name.trim()
        return name.length > 0 ? { kind: 'volume', pattern: name } : null
    }
    return null
}

/**
 * Returns every protection that matches the given resource, ordered strongest first (exact pin, pattern, label).
 * @param resource The inventory object.
 * @param protections Optional explicit pins and pattern rules configured for the node.
 */
export function matchCleanupProtections(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'facts'>,
    protections: readonly CleanupProtectionRule[] = [],
): CleanupProtectionMatch[] {
    const matches: CleanupProtectionMatch[] = []
    for (const protection of protections) {
        if (protection.kind === 'item' && protection.value === resource.id) {
            matches.push({
                source: 'pin',
                code: 'userPin',
                reason: 'Pinned by user',
                protectionId: protection.id,
            })
        }
    }
    const repository = cleanupImageRepository(resource)
    for (const protection of protections) {
        if (protection.kind === 'imageRepository' && repository !== null && repository === protection.value) {
            matches.push({
                source: 'pattern',
                code: 'userPattern',
                reason: clip(`Protected by pattern: every image of ${protection.value}`),
                protectionId: protection.id,
            })
        } else if (
            protection.kind === 'composeProjectVolume' &&
            resource.kind === 'volume' &&
            resource.facts?.composeProject === protection.value
        ) {
            matches.push({
                source: 'pattern',
                code: 'userPattern',
                reason: clip(`Protected by pattern: every volume of project ${protection.value}`),
                protectionId: protection.id,
            })
        }
    }
    if (resource.facts?.keep === true) {
        matches.push({
            source: 'label',
            code: 'keepLabel',
            reason: CLEANUP_PROTECTED_REASON,
            protectionId: null,
        })
    }
    return matches
}

/**
 * Returns the primary protection matching the resource (exact pin, then pattern, then keep label), or `null`.
 * @param resource The inventory object.
 * @param protections Optional explicit pins and pattern rules configured for the node.
 */
export function matchCleanupProtection(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'facts'>,
    protections: readonly CleanupProtectionRule[] = [],
): CleanupProtectionMatch | null {
    return matchCleanupProtections(resource, protections)[0] ?? null
}

/**
 * Whether an object is protected by an exact pin, a pattern pin, or the `nodestats.cleanup=keep` label.
 * Protected objects are never selectable and never recommended.
 * @param resource The inventory object.
 * @param protections Optional explicit pins and pattern rules configured for the node.
 */
export function cleanupIsProtected(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'facts'>,
    protections: readonly CleanupProtectionRule[] = [],
): boolean {
    return matchCleanupProtection(resource, protections) !== null
}

function riskRankAll(level: CleanupRiskLevel): number {
    return level === 'protected' ? LEVELS_BY_RISK.length : riskIndex(level)
}

function maxRiskLevelAll(a: CleanupRiskLevel, b: CleanupRiskLevel): CleanupRiskLevel {
    return riskRankAll(a) >= riskRankAll(b) ? a : b
}

/**
 * Returns the stopped container holder ids for an `inUse` image or volume held exclusively by stopped containers
 * present in the inventory (`usedByRunning === 0`, non-empty `usedBy`, and every holder is an executable
 * `stoppedContainer` in `byId`). Returns `null` when the resource is not eligible for bundled removal.
 */
export function cleanupBundleHolders(
    resource: Pick<CleanupInventoryResource, 'kind' | 'inUse' | 'executable' | 'facts'>,
    byId: ReadonlyMap<string, Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'executable'>>,
): string[] | null {
    if (!resource.inUse || !resource.executable) return null
    if (resource.kind !== 'image' && resource.kind !== 'volume') return null
    const facts = resource.facts
    if (!facts || facts.usedByRunning !== 0 || !Array.isArray(facts.usedBy) || facts.usedBy.length === 0) return null
    const holders: string[] = []
    const seen = new Set<string>()
    for (const holderId of facts.usedBy) {
        const holder = byId.get(holderId)
        if (!holder || holder.kind !== 'stoppedContainer' || !holder.executable) return null
        if (!seen.has(holderId)) {
            seen.add(holderId)
            holders.push(holderId)
        }
    }
    return holders
}

/**
 * Returns the holder ids missing from `selectedIds` for a bundle-held `inUse` resource. Returns `[]` when the
 * resource is not `inUse` or every holder is already included in `selectedIds`, and `null` when the resource
 * cannot be unlocked by selecting stopped containers.
 */
export function cleanupMissingBundleHolders(
    resource: Pick<CleanupInventoryResource, 'kind' | 'inUse' | 'executable' | 'facts'>,
    selectedIds: ReadonlySet<string>,
    byId: ReadonlyMap<string, Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'executable'>>,
): string[] | null {
    if (!resource.inUse) return []
    const holders = cleanupBundleHolders(resource, byId)
    if (!holders) return null
    return holders.filter((holderId) => !selectedIds.has(holderId))
}

/**
 * Why an object cannot be selected, or `null` when it can. When `bundlesSupported` is true, an `inUse` image or
 * volume held exclusively by non-protected stopped containers in the inventory is selectable as part of a bundle.
 * Protections (pins, patterns, keep label) always win.
 */
export function cleanupBundleSelectionBlock(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'inUse' | 'executable' | 'facts'>,
    byId: ReadonlyMap<string, Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'executable' | 'facts'>>,
    protections: readonly CleanupProtectionRule[] = [],
    bundlesSupported = false,
): string | null {
    const protection = matchCleanupProtection(resource, protections)
    if (protection) return protection.reason
    if (resource.kind === 'systemLog' || !resource.executable) return cleanupBlockedReason(resource)
    if (!resource.inUse) return null
    if (!bundlesSupported) return cleanupBlockedReason(resource)
    const holders = cleanupBundleHolders(resource, byId)
    if (!holders) return cleanupBlockedReason(resource)
    for (const holderId of holders) {
        const holder = byId.get(holderId)
        if (holder && cleanupIsProtected(holder, protections)) {
            return clip(`Held by protected stopped container ${holder.name}`)
        }
    }
    return null
}

/**
 * Computes single-container bundle summaries from inventory resources and their assessments. Only images and
 * volumes held exclusively by exactly one stopped container (`usedByRunning === 0`, `usedBy.length === 1`) are
 * attached to that container's bundle.
 */
export function computeCleanupBundles(
    resources: readonly CleanupInventoryResource[],
    assessments: ReadonlyMap<string, Pick<CleanupAssessment, 'level'>>,
): CleanupBundle[] {
    const byId = new Map(resources.map((resource) => [resource.id, resource]))
    const membersByContainer = new Map<string, CleanupInventoryResource[]>()
    for (const resource of resources) {
        const holders = cleanupBundleHolders(resource, byId)
        if (!holders || holders.length !== 1) continue
        const containerId = holders[0]!
        const list = membersByContainer.get(containerId) ?? []
        list.push(resource)
        membersByContainer.set(containerId, list)
    }
    const bundles: CleanupBundle[] = []
    for (const [containerId, dependents] of membersByContainer.entries()) {
        const container = byId.get(containerId)
        if (!container) continue
        const sortedDependents = [...dependents].sort(
            (left, right) =>
                cleanupExecutionOrder(left.kind) - cleanupExecutionOrder(right.kind) ||
                left.name.localeCompare(right.name) ||
                left.id.localeCompare(right.id),
        )
        const allMembers = [container, ...sortedDependents]
        const level = allMembers.reduce<CleanupRiskLevel>(
            (highest, member) => maxRiskLevelAll(highest, assessments.get(member.id)?.level ?? 'medium'),
            'safe',
        )
        const reclaimableBytes = allMembers.reduce((sum, member) => sum + (member.estimatedBytes ?? 0), 0)
        bundles.push({
            bundleId: container.id,
            containerId: container.id,
            containerName: container.name,
            memberIds: allMembers.map((member) => member.id),
            reclaimableBytes,
            level,
        })
    }
    return bundles.sort(
        (left, right) =>
            riskRankAll(left.level) - riskRankAll(right.level) ||
            right.reclaimableBytes - left.reclaimableBytes ||
            left.containerName.localeCompare(right.containerName) ||
            left.containerId.localeCompare(right.containerId),
    )
}

/**
 * Why an object cannot be selected, or `null` when it can. A protected object is refused with the reason of its
 * strongest protection (pin, pattern, or keep label).
 * @param resource The inventory object.
 * @param protections Optional explicit pins and pattern rules configured for the node.
 */
export function cleanupSelectionBlock(
    resource: Pick<CleanupInventoryResource, 'id' | 'kind' | 'name' | 'inUse' | 'executable' | 'facts'>,
    protections: readonly CleanupProtectionRule[] = [],
): string | null {
    const protection = matchCleanupProtection(resource, protections)
    return protection ? protection.reason : cleanupBlockedReason(resource)
}

type Subject = {
    resource: CleanupInventoryResource
    kind: CleanupResourceKind
    facts: CleanupResourceFacts | undefined
    created: number | null
    lastUsed: number | null
    finished: number | null
    repository: string | null
    tag: string | null
    image: string | null
    locallyBuilt: boolean
    anonymous: boolean
    database: 'name' | 'image' | null
    keep: boolean
    composeProject: string | null
    usedBy: readonly string[] | null
    usedByRunning: number | null
    restartPolicy: string | null
    exitCode: number | null
    writableBytes: number | null
    usageCount: number | null
}

type Dated = Subject & { created: number }

type ProjectCount = { running: number; stopped: number }

type Scope = {
    now: number
    protections: readonly CleanupProtectionRule[]
    subjects: readonly Subject[]
    /** Containers of a compose project, `null` when the project list cannot tell. */
    projectOf(name: string): ProjectCount | null
    /** Newest creation or change of the objects of a compose project, `null` when one of them has no time. */
    newestOfProject(name: string): number | null
    /** Other images of the same repository that have a creation time. */
    peersOf(subject: Subject): Dated[]
    runningTagsOf(repository: string): readonly string[]
    newestTagOf(repository: string): string | null
    databaseVolumes: readonly Subject[]
    /** Most recent observed running timestamp (epoch ms) for a subject, or `null` when never observed. */
    lastSeenOf(subject: Subject): number | null
    /** Oldest timestamp (epoch ms) covered by kept observation history, or `null` when unavailable. */
    historySince: number | null
    /** Recorded regret matching a subject, or `null` when none. */
    regretOf(subject: Subject): CleanupRegretEntry | null
}

type Hit = { text: string; strength?: Strength }

type Rule = {
    code: string
    direction: 'raise' | 'lower'
    strength: Strength
    /** Sorts the reasons inside one direction and strength: the stronger rule first. */
    weight: number
    kinds: readonly CleanupResourceKind[] | 'any'
    /** Raising rules: the least level the object gets while the rule fires. */
    floor?: RiskLevel
    stillNeeded?: Exclude<StillNeeded, 'unknown'>
    disruption?: Exclude<Disruption, 'unknown'>
    match(subject: Subject, scope: Scope): Hit | null
}

function toMillis(value: unknown): number | null {
    if (typeof value !== 'string') return null
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
}

function mentionsDatabase(text: string): boolean {
    return text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .some((word) => DATABASE_WORDS.has(word) || (word.length > 2 && word.length <= 12 && word.endsWith('db')))
}

function databaseHint(
    kind: CleanupResourceKind,
    name: string,
    anonymous: boolean,
    facts: CleanupResourceFacts | undefined,
): Subject['database'] {
    if (kind !== 'volume') return null
    const labels: (string | undefined)[] = anonymous ? [] : [name, facts?.composeProject, facts?.composeService]
    if (mentionsDatabase(labels.filter((part): part is string => typeof part === 'string').join(' '))) return 'name'
    if (facts?.image && mentionsDatabase(facts.image)) return 'image'
    return null
}

function toSubject(resource: CleanupInventoryResource): Subject {
    const facts = resource.facts
    const anonymous = facts?.anonymous === true || (resource.kind === 'volume' && ANONYMOUS_NAME.test(resource.name))
    return {
        resource,
        kind: resource.kind,
        facts,
        created: toMillis(facts?.createdAt),
        lastUsed: toMillis(facts?.lastUsedAt),
        finished: toMillis(facts?.finishedAt),
        repository: facts?.repository ?? null,
        tag: facts?.tag ?? null,
        image: facts?.image ?? null,
        locallyBuilt: facts?.pullable === false,
        anonymous,
        database: databaseHint(resource.kind, resource.name, anonymous, facts),
        keep: facts?.keep === true,
        composeProject: facts?.composeProject ?? null,
        usedBy: facts?.usedBy ?? null,
        usedByRunning: facts?.usedByRunning ?? null,
        restartPolicy: facts?.restartPolicy ?? null,
        exitCode: facts?.exitCode ?? null,
        writableBytes: facts?.writableBytes ?? null,
        usageCount: facts?.usageCount ?? null,
    }
}

function isDated(subject: Subject): subject is Dated {
    return subject.created !== null
}

function newestStamp(subject: Subject): number | null {
    const stamps = [subject.created, subject.finished].filter((stamp): stamp is number => stamp !== null)
    return stamps.length === 0 ? null : Math.max(...stamps)
}

function normalizeLastSeen(source: CleanupAssessmentContext['lastSeenRunning']): Map<string, number> {
    const map = new Map<string, number>()
    if (!source) return map
    const entries = source instanceof Map ? source.entries() : Object.entries(source)
    for (const [key, value] of entries) {
        if (typeof value === 'number' && Number.isFinite(value)) map.set(key, value)
    }
    return map
}

function buildScope(
    input: CleanupAssessmentInput,
    now: number,
    protections: readonly CleanupProtectionRule[],
    context: Pick<CleanupAssessmentContext, 'lastSeenRunning' | 'historySince' | 'regrets'> = {},
): Scope {
    const subjects = input.resources.map(toSubject)
    const projectList = input.projects ?? null
    const projects = new Map((projectList ?? []).map((project) => [project.name, project]))
    // A list at the bound may be cut short, so a project missing from it proves nothing.
    const projectsComplete = projectList !== null && projectList.length < CLEANUP_FACTS_MAX_GROUPS
    const repositories = new Map((input.repositories ?? []).map((repository) => [repository.name, repository]))
    const lastSeenMap = normalizeLastSeen(context.lastSeenRunning)
    const historySince =
        typeof context.historySince === 'number' && Number.isFinite(context.historySince) ? context.historySince : null
    const regretMap = new Map<string, CleanupRegretEntry>()
    for (const entry of context.regrets ?? []) {
        const key = `${entry.kind}:${entry.pattern}`
        const existing = regretMap.get(key)
        if (!existing || entry.reappearedAt > existing.reappearedAt) regretMap.set(key, entry)
    }
    const imagesByRepository = new Map<string, Subject[]>()
    const stampsByProject = new Map<string, (number | null)[]>()
    for (const subject of subjects) {
        if (subject.kind === 'image' && subject.repository !== null) {
            imagesByRepository.set(subject.repository, [...(imagesByRepository.get(subject.repository) ?? []), subject])
        }
        if (subject.composeProject !== null) {
            stampsByProject.set(subject.composeProject, [
                ...(stampsByProject.get(subject.composeProject) ?? []),
                newestStamp(subject),
            ])
        }
    }
    return {
        now,
        protections,
        subjects,
        historySince,
        projectOf(name) {
            const project = projects.get(name)
            if (project) return { running: project.running, stopped: project.stopped }
            return projectsComplete ? { running: 0, stopped: 0 } : null
        },
        newestOfProject(name) {
            const stamps = stampsByProject.get(name) ?? []
            if (stamps.length === 0 || stamps.some((stamp) => stamp === null)) return null
            return Math.max(...(stamps as number[]))
        },
        peersOf(subject) {
            const peers = subject.repository === null ? [] : (imagesByRepository.get(subject.repository) ?? [])
            return peers.filter((peer): peer is Dated => peer !== subject && isDated(peer))
        },
        runningTagsOf(repository) {
            return repositories.get(repository)?.runningTags ?? []
        },
        newestTagOf(repository) {
            return repositories.get(repository)?.newestTag ?? null
        },
        databaseVolumes: subjects.filter((subject) => subject.kind === 'volume' && subject.database !== null),
        lastSeenOf(subject) {
            let newest: number | null = null
            for (const key of cleanupObservationKeys(subject.resource)) {
                const seen = lastSeenMap.get(key)
                if (seen !== undefined && (newest === null || seen > newest)) newest = seen
            }
            return newest
        },
        regretOf(subject) {
            const key = cleanupRegretKey(subject.resource)
            if (!key) return null
            return regretMap.get(`${key.kind}:${key.pattern}`) ?? null
        },
    }
}

/** `engine/cluster/namespace/kind/name` → the name, which is the last part of the id. */
function nameOfId(id: string): string {
    return id.split('/').slice(4).join('/') || id
}

function lastSegment(value: string): string {
    return value.slice(value.lastIndexOf('/') + 1)
}

/** Splits `repository:tag` the way Docker writes an image reference. */
function parseReference(reference: string): { repository: string; tag: string | null } {
    const slash = reference.lastIndexOf('/')
    const colon = reference.lastIndexOf(':')
    return colon > slash
        ? { repository: reference.slice(0, colon), tag: reference.slice(colon + 1) }
        : { repository: reference, tag: null }
}

function majorOf(tag: string): string | null {
    return /^(\d+)/.exec(tag)?.[1] ?? null
}

function plural(count: number, unit: string): string {
    return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/** A span of time in words: "3 hours", "41 days", "2 months". */
function duration(ms: number): string {
    const minutes = Math.floor(Math.max(0, ms) / MINUTE_MS)
    if (minutes < 60) return plural(Math.max(1, minutes), 'minute')
    const hours = Math.floor(minutes / 60)
    if (hours < 48) return plural(hours, 'hour')
    const days = Math.floor(hours / 24)
    if (days < 60) return plural(days, 'day')
    return plural(Math.floor(days / 30), 'month')
}

function ago(at: number, now: number): string {
    const diff = now - at
    return diff < MINUTE_MS ? 'just now' : `${duration(diff)} ago`
}

function clip(text: string): string {
    return text.length <= MAX_REASON_LENGTH ? text : `${text.slice(0, MAX_REASON_LENGTH - 1)}…`
}

function hasRestartPolicy(subject: Subject): boolean {
    return subject.restartPolicy !== null && subject.restartPolicy !== 'no' && subject.restartPolicy !== ''
}

function hasNoRestartPolicy(subject: Subject): boolean {
    return subject.restartPolicy === 'no' || subject.restartPolicy === ''
}

/**
 * The rule table of ruleset 1. A raising rule sets a floor, a lowering rule moves the level one step down at most and
 * only when no raising rule fired. A rule that needs a fact the agent did not send does not fire.
 */
const RULES: readonly Rule[] = [
    {
        code: 'regretted',
        direction: 'raise',
        strength: 'fact',
        weight: 98,
        kinds: ['image', 'volume'],
        floor: 'medium',
        stillNeeded: 'likely',
        match(subject, scope) {
            const regret = scope.regretOf(subject)
            if (!regret) return null
            const label = regret.displayName?.trim() || regret.pattern
            return { text: `You restored ${label} after the last cleanup` }
        },
    },
    {
        code: 'volumeOfLiveProject',
        direction: 'raise',
        strength: 'fact',
        weight: 100,
        kinds: ['volume'],
        floor: 'high',
        stillNeeded: 'likely',
        disruption: 'breaksService',
        match(subject, scope) {
            if (subject.composeProject === null) return null
            const project = scope.projectOf(subject.composeProject)
            if (project === null || project.running + project.stopped === 0) return null
            return { text: `Belongs to compose project ${subject.composeProject}, which still has containers` }
        },
    },
    {
        code: 'stoppedServiceOfLiveProject',
        direction: 'raise',
        strength: 'fact',
        weight: 95,
        kinds: ['stoppedContainer'],
        floor: 'high',
        stillNeeded: 'likely',
        disruption: 'breaksService',
        match(subject, scope) {
            if (subject.composeProject !== null) {
                const project = scope.projectOf(subject.composeProject)
                if (project !== null && project.running > 0) {
                    return { text: `Part of compose project ${subject.composeProject}, which is running` }
                }
            }
            if (hasRestartPolicy(subject)) {
                return { text: `Has restart policy ${subject.restartPolicy}, so it is meant to run` }
            }
            return null
        },
    },
    {
        code: 'databaseVolume',
        direction: 'raise',
        strength: 'hint',
        weight: 90,
        kinds: ['volume'],
        floor: 'high',
        stillNeeded: 'likely',
        disruption: 'breaksService',
        match(subject) {
            if (subject.database === null) return null
            if (subject.database === 'image') return { text: `Last used by ${subject.image ?? ''}, a database image` }
            return {
                text: subject.image
                    ? `Name suggests database data, last used by ${subject.image}`
                    : 'Name suggests database data',
            }
        },
    },
    {
        code: 'rollbackTag',
        direction: 'raise',
        strength: 'hint',
        weight: 85,
        kinds: ['image'],
        floor: 'high',
        stillNeeded: 'likely',
        disruption: 'breaksRollback',
        match(subject) {
            if (subject.tag === null || !ROLLBACK_TAG.test(subject.tag)) return null
            return { text: `Tag name suggests a rollback point (${subject.tag})` }
        },
    },
    {
        code: 'recentlyRan',
        direction: 'raise',
        strength: 'fact',
        weight: 72,
        kinds: ['image', 'volume', 'stoppedContainer'],
        floor: 'medium',
        stillNeeded: 'likely',
        match(subject, scope) {
            const lastSeen = scope.lastSeenOf(subject)
            if (lastSeen === null || scope.now - lastSeen > CLEANUP_LAST_RUN_RECENT_MS) return null
            const noun = subject.kind === 'image' ? 'Image' : subject.kind === 'volume' ? 'Volume' : 'Container'
            return { text: `${noun} ${subject.resource.name} last ran here ${ago(lastSeen, scope.now)}` }
        },
    },
    {
        code: 'recentlyCreated',
        direction: 'raise',
        strength: 'fact',
        weight: 70,
        kinds: 'any',
        floor: 'medium',
        stillNeeded: 'likely',
        match(subject, scope) {
            const recent = [
                { label: 'Created', at: subject.created },
                { label: 'Last used', at: subject.lastUsed },
            ]
                .filter((entry): entry is { label: string; at: number } => entry.at !== null)
                .filter((entry) => scope.now - entry.at <= CLEANUP_RECENT_MS)
                .sort((a, b) => b.at - a.at)
            const newest = recent[0]
            return newest ? { text: `${newest.label} ${ago(newest.at, scope.now)}` } : null
        },
    },
    {
        code: 'previousRelease',
        direction: 'raise',
        strength: 'hint',
        weight: 60,
        kinds: ['image'],
        floor: 'medium',
        stillNeeded: 'possible',
        disruption: 'breaksRollback',
        match(subject, scope) {
            const repository = subject.repository
            const tag = subject.tag
            const created = subject.created
            if (!subject.locallyBuilt || repository === null || tag === null || created === null) return null
            const peers = scope.peersOf(subject)
            const newer = peers.filter((peer) => peer.created > created)
            // Positional: the newest older tag before a running or the newest tag of the repository.
            const running = scope.runningTagsOf(repository)
            const newestTag = scope.newestTagOf(repository)
            const anchor = newer
                .filter((peer) => peer.tag !== null && (running.includes(peer.tag) || peer.tag === newestTag))
                .reduce<Dated | null>(
                    (best, peer) => (best === null || peer.created > best.created ? peer : best),
                    null,
                )
            if (anchor !== null) {
                const anchorTag = anchor.tag ?? ''
                const betweenThem = peers.some((peer) => peer.created > created && peer.created < anchor.created)
                if (!betweenThem) {
                    const label = running.includes(anchorTag)
                        ? `the running ${repository}:${anchorTag}`
                        : `the newest ${repository}:${anchorTag}`
                    return { text: `Previous version of ${label}`, strength: 'fact' }
                }
            }
            // Name only: an earlier release by its tag, with a newer tag of the same repository.
            if (PRIOR_RELEASE_TAG.test(tag) && newer.length > 0) {
                return { text: `Tag name suggests an earlier release, and a newer tag of ${repository} exists` }
            }
            return null
        },
    },
    {
        code: 'imageForStoredData',
        direction: 'raise',
        strength: 'fact',
        weight: 65,
        kinds: ['image'],
        floor: 'medium',
        stillNeeded: 'possible',
        disruption: 'breaksService',
        match(subject, scope) {
            if (subject.repository === null || subject.tag === null) return null
            const major = majorOf(subject.tag)
            if (major === null) return null
            const repositoryKey = lastSegment(subject.repository).toLowerCase()
            const volume = scope.databaseVolumes.find((candidate) => {
                if (candidate.image === null) return false
                const used = parseReference(candidate.image)
                return (
                    lastSegment(used.repository).toLowerCase() === repositoryKey &&
                    used.tag !== null &&
                    majorOf(used.tag) === major
                )
            })
            return volume
                ? { text: `Volume ${volume.resource.name} was written by this version; needed to read or upgrade it` }
                : null
        },
    },
    {
        code: 'usedByStoppedOnly',
        direction: 'raise',
        strength: 'fact',
        weight: 50,
        kinds: ['image', 'volume'],
        floor: 'medium',
        stillNeeded: 'possible',
        disruption: 'restartCost',
        match(subject) {
            if (subject.usedBy === null || subject.usedBy.length === 0 || subject.usedByRunning !== 0) return null
            const names = subject.usedBy.map(nameOfId)
            return {
                text:
                    names.length === 1
                        ? `Only used by stopped container ${names[0]}`
                        : `Only used by ${names.length} stopped containers, among them ${names[0]}`,
            }
        },
    },
    {
        code: 'crashedNotStopped',
        direction: 'raise',
        strength: 'fact',
        weight: 55,
        kinds: ['stoppedContainer'],
        floor: 'medium',
        stillNeeded: 'possible',
        match(subject, scope) {
            if (subject.exitCode === null || subject.exitCode === 0 || subject.finished === null) return null
            if (scope.now - subject.finished > CLEANUP_CRASH_WINDOW_MS) return null
            return { text: `Exited with an error ${ago(subject.finished, scope.now)}; its logs go with it` }
        },
    },
    {
        code: 'noEvidence',
        direction: 'raise',
        strength: 'fact',
        weight: 40,
        kinds: 'any',
        floor: 'medium',
        match(subject) {
            if (subject.facts !== undefined || subject.kind === 'systemLog') return null
            return { text: 'Not enough information to rate this object' }
        },
    },
    {
        code: 'staleCache',
        direction: 'lower',
        strength: 'fact',
        weight: 30,
        kinds: ['buildCache'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            if (subject.lastUsed !== null && scope.now - subject.lastUsed > CLEANUP_CACHE_STALE_MS) {
                return { text: `Not used by a build in ${duration(scope.now - subject.lastUsed)}` }
            }
            if (
                subject.usageCount === 1 &&
                subject.created !== null &&
                scope.now - subject.created > CLEANUP_CACHE_NEW_MS
            ) {
                return { text: `Used by one build only, created ${ago(subject.created, scope.now)}` }
            }
            return null
        },
    },
    {
        code: 'supersededBuild',
        direction: 'lower',
        strength: 'fact',
        weight: 35,
        kinds: ['image'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            const repository = subject.repository
            const created = subject.created
            if (!subject.locallyBuilt || repository === null || created === null) return null
            const running = scope.runningTagsOf(repository)
            const newer = scope.peersOf(subject).filter((peer) => peer.created > created)
            if (newer.length < 2) return null
            const inUse = newer.find((peer) => peer.resource.inUse || (peer.tag !== null && running.includes(peer.tag)))
            if (inUse === undefined) return null
            return {
                text: `${newer.length} newer builds of this image exist, ${inUse.tag ?? inUse.resource.name} is in use`,
            }
        },
    },
    {
        code: 'notRunRecently',
        direction: 'lower',
        strength: 'fact',
        weight: 26,
        kinds: ['image', 'volume', 'stoppedContainer'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            const lastSeen = scope.lastSeenOf(subject)
            if (lastSeen !== null) {
                if (scope.now - lastSeen <= CLEANUP_LAST_RUN_RECENT_MS) return null
                return { text: `Last seen running here ${ago(lastSeen, scope.now)}` }
            }
            if (scope.historySince === null || scope.now - scope.historySince < CLEANUP_LAST_RUN_RECENT_MS) {
                return null
            }
            return { text: `Not seen running here in the last ${duration(scope.now - scope.historySince)}` }
        },
    },
    {
        code: 'experimentTag',
        direction: 'lower',
        strength: 'hint',
        weight: 25,
        kinds: ['image'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            if (subject.tag === null || subject.created === null) return null
            if (scope.now - subject.created <= CLEANUP_EXPERIMENT_MS) return null
            if (!EXPERIMENT_TAG.test(subject.tag)) return null
            return { text: `Tag name suggests a temporary build (${subject.tag})` }
        },
    },
    {
        code: 'oneOffContainer',
        direction: 'lower',
        strength: 'fact',
        weight: 28,
        kinds: ['stoppedContainer'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            if (subject.composeProject !== null || !hasNoRestartPolicy(subject)) return null
            if (subject.exitCode !== 0 || subject.finished === null) return null
            if (scope.now - subject.finished <= CLEANUP_EXPERIMENT_MS) return null
            if (subject.writableBytes === null || subject.writableBytes >= CLEANUP_ONE_OFF_MAX_WRITABLE_BYTES)
                return null
            const written = subject.writableBytes === 0 ? 'nothing written' : 'almost nothing written'
            return { text: `Finished cleanly ${ago(subject.finished, scope.now)}, ${written}` }
        },
    },
    {
        code: 'orphanedVolume',
        direction: 'lower',
        strength: 'fact',
        weight: 20,
        kinds: ['volume'],
        stillNeeded: 'unlikely',
        match(subject, scope) {
            if (!subject.anonymous || subject.composeProject !== null) return null
            if (subject.usedBy === null || subject.usedBy.length > 0) return null
            if (subject.created === null || scope.now - subject.created <= CLEANUP_ORPHAN_MS) return null
            return {
                text: `Anonymous volume that no container uses, created ${ago(subject.created, scope.now)} (stays medium)`,
            }
        },
    },
    {
        code: 'orphanedProject',
        direction: 'lower',
        strength: 'fact',
        weight: 22,
        kinds: 'any',
        stillNeeded: 'unlikely',
        match(subject, scope) {
            if (subject.composeProject === null) return null
            const project = scope.projectOf(subject.composeProject)
            if (project === null || project.running + project.stopped > 0) return null
            const newest = scope.newestOfProject(subject.composeProject)
            if (newest === null || scope.now - newest <= CLEANUP_ORPHAN_MS) return null
            return {
                text: `Compose project ${subject.composeProject} has no containers left; its newest object was changed ${ago(newest, scope.now)}`,
            }
        },
    },
]

/** The codes of the rules of ruleset 1, in table order. The protection `keepLabel` is not in the table. */
export const CLEANUP_RULE_CODES: readonly string[] = RULES.map((rule) => rule.code)

type Baseline = {
    level: RiskLevel
    recoverability: Recoverability
    code: string
    text: string
}

/** The level an object starts from, by what removing it would cost. Missing facts give `unknown` and `medium`. */
function baselineOf(subject: Subject): Baseline {
    const unknown = (text: string): Baseline => ({
        level: 'medium',
        recoverability: 'unknown',
        code: 'unknownRecoverability',
        text,
    })
    switch (subject.kind) {
        case 'danglingLayer':
            return {
                level: 'safe',
                recoverability: 'regenerable',
                code: 'regenerable',
                text: 'Untagged layer that nothing refers to',
            }
        case 'buildCache':
            return {
                level: 'safe',
                recoverability: 'regenerable',
                code: 'regenerable',
                text: 'Build cache: the next build recreates what it needs',
            }
        case 'image':
            if (subject.facts?.pullable === true) {
                return {
                    level: 'low',
                    recoverability: 'repullable',
                    code: 'repullable',
                    text: 'Can be pulled again from its registry',
                }
            }
            if (subject.facts?.pullable === false) {
                return {
                    level: 'medium',
                    recoverability: 'rebuildable',
                    code: 'rebuildable',
                    text: 'Built locally: it comes back only by building it again',
                }
            }
            return unknown('Not known whether it can be pulled again')
        case 'stoppedContainer':
            if (subject.writableBytes === 0) {
                return {
                    level: 'low',
                    recoverability: 'regenerable',
                    code: 'regenerable',
                    text: 'Stopped with nothing written: recreated from its image',
                }
            }
            if (subject.writableBytes !== null) {
                return {
                    level: 'medium',
                    recoverability: 'irrecoverable',
                    code: 'irrecoverable',
                    text: 'Its writable layer holds data that cannot be recovered',
                }
            }
            return unknown('Not known what its writable layer holds')
        case 'volume':
            return {
                level: 'medium',
                recoverability: 'irrecoverable',
                code: 'irrecoverable',
                text: 'Volume data cannot come back once removed',
            }
        case 'unusedClaim':
            return {
                level: 'medium',
                recoverability: 'irrecoverable',
                code: 'irrecoverable',
                text: 'Claim data cannot come back once removed',
            }
        case 'finishedPod':
            return {
                level: 'low',
                recoverability: 'regenerable',
                code: 'regenerable',
                text: 'Finished pod: its logs go, a new run recreates the workload',
            }
        case 'systemLog':
            return {
                level: 'medium',
                recoverability: 'irrecoverable',
                code: 'irrecoverable',
                text: 'Logs cannot come back once removed',
            }
    }
}

/** Reasons read protection first, then what raised the level, then what lowered it, then the baseline it started from. */
const DIRECTION_RANK: Record<Direction, number> = { protect: 0, raise: 1, lower: 2, baseline: 3 }
const STRENGTH_RANK: Record<Strength, number> = { fact: 0, hint: 1 }
const DISRUPTION_ORDER: readonly Exclude<Disruption, 'unknown'>[] = [
    'breaksService',
    'breaksRollback',
    'restartCost',
    'none',
]

type Ranked = {
    weight: number
    reason: CleanupAssessment['reasons'][number]
}

function assessOne(subject: Subject, scope: Scope): CleanupAssessment {
    const base = baselineOf(subject)
    const protections = matchCleanupProtections(subject.resource, scope.protections)
    const isProtected = protections.length > 0
    const fired: { rule: Rule; hit: Hit }[] = []
    for (const rule of RULES) {
        if (rule.kinds !== 'any' && !rule.kinds.includes(subject.kind)) continue
        const hit = rule.match(subject, scope)
        if (hit !== null) fired.push({ rule, hit })
    }
    const raised = fired.filter(({ rule }) => rule.direction === 'raise')
    // Lowering applies only when nothing raised the object, its recoverability is known and it is not protected.
    const lowered =
        raised.length === 0 && base.recoverability !== 'unknown' && !isProtected
            ? fired.filter(({ rule }) => rule.direction === 'lower')
            : []

    let level: RiskLevel = base.level
    for (const { rule } of raised) {
        if (rule.floor) level = maxLevel(level, rule.floor)
    }
    if (lowered.length > 0) level = stepDown(level)
    // A volume holds data that cannot come back, so no rule takes it below medium.
    if (subject.kind === 'volume') level = maxLevel(level, 'medium')
    const finalLevel: CleanupRiskLevel = isProtected ? 'protected' : level

    const ranked: Ranked[] = []
    for (const [index, protection] of protections.entries()) {
        ranked.push({
            weight: protections.length - index,
            reason: {
                code: protection.code,
                direction: 'protect',
                strength: 'fact',
                text: clip(protection.reason),
            },
        })
    }
    for (const { rule, hit } of [...raised, ...lowered]) {
        ranked.push({
            weight: rule.weight,
            reason: {
                code: rule.code,
                direction: rule.direction,
                strength: hit.strength ?? rule.strength,
                text: clip(hit.text),
            },
        })
    }
    ranked.push({
        weight: 0,
        reason: { code: base.code, direction: 'baseline', strength: 'fact', text: clip(base.text) },
    })
    ranked.sort(
        (a, b) =>
            DIRECTION_RANK[a.reason.direction] - DIRECTION_RANK[b.reason.direction] ||
            STRENGTH_RANK[a.reason.strength] - STRENGTH_RANK[b.reason.strength] ||
            b.weight - a.weight,
    )

    const stillNeeded: StillNeeded = raised.some(({ rule }) => rule.stillNeeded === 'likely')
        ? 'likely'
        : raised.some(({ rule }) => rule.stillNeeded === 'possible')
          ? 'possible'
          : lowered.some(({ rule }) => rule.stillNeeded === 'unlikely')
            ? 'unlikely'
            : 'unknown'

    const disruption: Disruption =
        DISRUPTION_ORDER.find((candidate) => raised.some(({ rule }) => rule.disruption === candidate)) ??
        (subject.facts === undefined ? 'unknown' : 'none')

    const selectable = cleanupSelectionBlock(subject.resource, scope.protections) === null
    const recommended = selectable && (finalLevel === 'safe' || finalLevel === 'low')

    return {
        level: finalLevel,
        recoverability: base.recoverability,
        stillNeeded,
        disruption,
        reasons: ranked.slice(0, 12).map(({ reason }) => reason),
        recommended,
        bundleId: null,
        ruleset: CLEANUP_RULESET,
    }
}

/**
 * Rates every object of an inventory. Pure: the result depends only on the input and the context, never on the
 * clock or the machine, and it is not part of the inventory revision, so a rule change never invalidates a dry run.
 *
 * @param inventory The resources with their facts, and the compose projects and image repositories when the agent sent them.
 * @param context The current time, in epoch milliseconds.
 * @returns The assessment of every resource, keyed by its inventory id.
 */
export function assessCleanupInventory(
    inventory: CleanupAssessmentInput,
    context: CleanupAssessmentContext,
): Map<string, CleanupAssessment> {
    const scope = buildScope(inventory, context.now, context.protections ?? [], context)
    const assessments = new Map<string, CleanupAssessment>()
    for (const subject of scope.subjects) assessments.set(subject.resource.id, assessOne(subject, scope))
    const bundles = computeCleanupBundles(inventory.resources, assessments)
    for (const bundle of bundles) {
        for (const memberId of bundle.memberIds) {
            const current = assessments.get(memberId)
            if (current) assessments.set(memberId, { ...current, bundleId: bundle.bundleId })
        }
    }
    return assessments
}
