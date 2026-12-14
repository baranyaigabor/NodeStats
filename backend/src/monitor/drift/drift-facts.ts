import {
    DRIFT_MAX_FACTS,
    DRIFT_VALUE_MAX_LENGTH,
    DriftCategorySchema,
    type DriftCategory,
    type InventorySectionInput,
    type WorkloadInventorySection,
} from '@fullstack-starter/shared'

/** One canonical fact of an inventory: what it describes, which attribute it is and its value. */
export type FactEntry = { category: DriftCategory; subject: string | null; attribute: string; value: string }

/** The facts of a snapshot by key, canonical and bounded. */
export type FactMap = Record<string, string>

/** A snapshot reduced to what the diff needs. */
export type FactSnapshot = {
    facts: FactMap
    complete: boolean
    authoritative: ReadonlySet<DriftCategory>
}

/** The parts of a fact key. */
export type FactKeyParts = { category: DriftCategory; subject: string | null; attribute: string }

const KEY_SEPARATOR = '/'
const KEY_SEGMENTS = 3
const SUBJECT_MAX_LENGTH = 512
const IMAGE_ATTRIBUTE = 'image'
const DIGEST_ATTRIBUTE = 'digest'
const REMOVABLE_ATTRIBUTES: Readonly<Partial<Record<DriftCategory, string>>> = {
    disk: 'device',
    engine: 'version',
    kubernetes: IMAGE_ATTRIBUTE,
    docker: IMAGE_ATTRIBUTE,
}
const COLLECTION_FIELDS = ['disks', 'containerEngines'] as const
const FIELD_PATH_SEPARATOR = '.'
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu
const WHITESPACE_RUN = /\s+/gu
const IMAGE_TAG_SUFFIX = /:[^/:]+$/u

/**
 * Cleans a text of an agent: normalizes Unicode, removes control and invisible characters, collapses whitespace and
 * cuts the result.
 * @param text Raw text.
 * @param limit Most characters kept.
 */
export function canonicalText(text: string, limit: number): string {
    return text.normalize('NFC').replace(INVISIBLE_CHARACTERS, ' ').replace(WHITESPACE_RUN, ' ').trim().slice(0, limit)
}

/**
 * Builds the stable key of a fact. Segments are percent encoded, so a subject can contain any character.
 * @param category Kind of the fact.
 * @param subject Item the fact describes, or null for a fact of the host itself.
 * @param attribute Attribute of the subject.
 */
export function factKey(category: DriftCategory, subject: string | null, attribute: string): string {
    return [category, encodeURIComponent(subject ?? ''), encodeURIComponent(attribute)].join(KEY_SEPARATOR)
}

/**
 * Reads a fact key back.
 * @param key Key built by {@link factKey}.
 * @returns The parts, or null for a key that is not valid.
 */
export function parseFactKey(key: string): FactKeyParts | null {
    const segments = key.split(KEY_SEPARATOR)
    const category = DriftCategorySchema.safeParse(segments[0])
    if (segments.length !== KEY_SEGMENTS || !category.success) return null
    try {
        const subject = decodeURIComponent(segments[1] ?? '')
        return {
            category: category.data,
            subject: subject === '' ? null : subject,
            attribute: decodeURIComponent(segments[2] ?? ''),
        }
    } catch {
        return null
    }
}

/**
 * Tells whether the absence of a fact in a complete snapshot means that the item was removed. Only the primary fact of
 * a collection item is removable. Scalars of the host and digests are never removed by absence.
 * @param key Fact key.
 */
export function isRemovable(key: string): boolean {
    const parts = parseFactKey(key)
    return parts !== null && REMOVABLE_ATTRIBUTES[parts.category] === parts.attribute
}

/**
 * The prefix shared by every fact of one item. Removing the item removes all of them.
 * @param key Fact key.
 */
export function itemPrefix(key: string): string {
    return key.split(KEY_SEPARATOR).slice(0, 2).join(KEY_SEPARATOR) + KEY_SEPARATOR
}

/**
 * Turns entries into a canonical fact map. The result does not depend on the order or the repetition of the entries:
 * values are cleaned, a key with different values keeps the smallest one and the map is cut to the most facts a scope
 * keeps.
 * @param entries Facts in any order.
 * @returns The map and whether it had to be cut.
 */
export function toFactMap(entries: readonly FactEntry[]): { facts: FactMap; truncated: boolean } {
    const merged = new Map<string, string>()
    for (const entry of entries) {
        const value = canonicalText(entry.value, DRIFT_VALUE_MAX_LENGTH)
        const subject = entry.subject === null ? null : canonicalText(entry.subject, SUBJECT_MAX_LENGTH)
        if (value === '' || subject === '') continue
        const key = factKey(entry.category, subject, entry.attribute)
        const known = merged.get(key)
        if (known === undefined || value < known) merged.set(key, value)
    }
    const keys = [...merged.keys()].sort()
    const kept = keys.slice(0, DRIFT_MAX_FACTS)
    return {
        facts: Object.fromEntries(kept.map((key) => [key, merged.get(key) as string])),
        truncated: keys.length > kept.length,
    }
}

function scalar(category: DriftCategory, attribute: string, value: string | number | undefined): FactEntry[] {
    return value === undefined ? [] : [{ category, subject: null, attribute, value: String(value) }]
}

type InventoryDisk = NonNullable<NonNullable<InventorySectionInput['disks']>[number]>
type InventoryEngine = NonNullable<NonNullable<InventorySectionInput['containerEngines']>[number]>

const PRESENT_VALUE = 'present'

function diskValue(disk: InventoryDisk): string {
    const parts = [disk.model, disk.sizeBytes === undefined ? undefined : `${disk.sizeBytes} B`]
    return parts.filter((part) => part !== undefined).join(' | ') || PRESENT_VALUE
}

function identifiedDisks(section: InventorySectionInput): Array<InventoryDisk & { id: string }> {
    return (section.disks ?? []).flatMap((disk) => (disk?.id === undefined ? [] : [{ ...disk, id: disk.id }]))
}

function namedEngines(section: InventorySectionInput): InventoryEngine[] {
    return (section.containerEngines ?? []).flatMap((engine) => (engine === null ? [] : [engine]))
}

/**
 * Lists the facts of a host inventory. The kernel, the architecture and the installed memory are facts of the host, a
 * disk is followed by its identifier and an engine by its name.
 * @param section The validated `inventory` section.
 */
export function inventoryEntries(section: InventorySectionInput): FactEntry[] {
    return [
        ...scalar('os', 'name', section.os?.name),
        ...scalar('os', 'version', section.os?.version),
        ...scalar('os', 'architecture', section.os?.architecture),
        ...scalar('kernel', 'version', section.os?.kernel),
        ...scalar('cpu', 'model', section.cpu?.model),
        ...scalar('cpu', 'logicalCount', section.cpu?.logicalCount),
        ...scalar('cpu', 'physicalCount', section.cpu?.physicalCount),
        ...scalar('memory', 'physicalBytes', section.memory?.totalBytes),
        ...identifiedDisks(section).map((disk) => ({
            category: 'disk' as const,
            subject: disk.id,
            attribute: 'device',
            value: diskValue(disk),
        })),
        ...namedEngines(section).map((engine) => ({
            category: 'engine' as const,
            subject: engine.name,
            attribute: 'version',
            value: engine.version ?? PRESENT_VALUE,
        })),
    ]
}

function inventoryAuthority(section: InventorySectionInput): Set<DriftCategory> {
    const authoritative = new Set<DriftCategory>()
    if (section.disks !== undefined) authoritative.add('disk')
    if (section.containerEngines !== undefined) authoritative.add('engine')
    return authoritative
}

function isCollectionField(field: string): boolean {
    return COLLECTION_FIELDS.some(
        (collection) => field === collection || field.startsWith(collection + FIELD_PATH_SEPARATOR),
    )
}

function collectionsAreWhole(section: InventorySectionInput): boolean {
    const everyDiskKnown = (section.disks ?? []).every((disk) => disk !== null && disk.id !== undefined)
    const everyEngineKnown = (section.containerEngines ?? []).every((engine) => engine !== null)
    return everyDiskKnown && everyEngineKnown && !(section.uncollected ?? []).some(isCollectionField)
}

/**
 * Tells whether the collections an inventory can remove items from (disks and engines) were read whole. Scalars are never
 * removed or added as events, so a field such as the CPU model that the agent could not collect does not matter. Without
 * a list of the fields that were not collected, only the flag of the agent can vouch for a whole inventory.
 */
function inventoryIsWhole(section: InventorySectionInput): boolean {
    if (section.partial === true) return false
    if (section.complete === true) return collectionsAreWhole(section)
    const explained = (section.uncollected ?? []).length > 0
    return explained && collectionsAreWhole(section)
}

function imageReference(image: string, tag: string | undefined): string {
    return tag !== undefined && !IMAGE_TAG_SUFFIX.test(image) ? `${image}:${tag}` : image
}

function imageEntries(
    category: 'kubernetes' | 'docker',
    subject: string,
    container: { image: string; tag?: string; digest?: string },
): FactEntry[] {
    const image: FactEntry = {
        category,
        subject,
        attribute: IMAGE_ATTRIBUTE,
        value: imageReference(container.image, container.tag),
    }
    const digest: FactEntry[] =
        container.digest === undefined
            ? []
            : [{ category, subject, attribute: DIGEST_ATTRIBUTE, value: container.digest.trim().toLowerCase() }]
    return [image, ...digest]
}

/**
 * Lists the facts of a workload inventory: the image tag and the known digest of every container of every deployment
 * and of every container of a local engine.
 * @param section The validated `workloadInventory` section.
 */
export function workloadEntries(section: WorkloadInventorySection): FactEntry[] {
    const deployments = (section.deployments ?? []).flatMap((deployment) =>
        deployment.containers.flatMap((container) =>
            imageEntries(
                'kubernetes',
                [deployment.cluster ?? '-', deployment.namespace, deployment.name, container.name].join(KEY_SEPARATOR),
                container,
            ),
        ),
    )
    const containers = (section.containers ?? []).flatMap((container) =>
        imageEntries('docker', `${container.engine ?? 'docker'}${KEY_SEPARATOR}${container.name}`, container),
    )
    return [...deployments, ...containers]
}

function workloadAuthority(section: WorkloadInventorySection): Set<DriftCategory> {
    const authoritative = new Set<DriftCategory>()
    if (section.deployments !== undefined) authoritative.add('kubernetes')
    if (section.containers !== undefined) authoritative.add('docker')
    return authoritative
}

function snapshotOf(
    entries: readonly FactEntry[],
    whole: boolean,
    authoritative: ReadonlySet<DriftCategory>,
): FactSnapshot {
    const { facts, truncated } = toFactMap(entries)
    return { facts, complete: whole && !truncated, authoritative }
}

/**
 * Reduces a host inventory section to a snapshot. A snapshot is complete only when its disks and engines were read whole
 * and nothing was cut. Fields named in `uncollected` that are not collections stay unknown and change nothing.
 * @param section The validated section.
 */
export function inventorySnapshot(section: InventorySectionInput): FactSnapshot {
    return snapshotOf(inventoryEntries(section), inventoryIsWhole(section), inventoryAuthority(section))
}

/**
 * Reduces a workload inventory section to a snapshot. It is complete only when the agent said so, nothing was cut and no
 * field is listed as unavailable.
 * @param section The validated section.
 */
export function workloadSnapshot(section: WorkloadInventorySection): FactSnapshot {
    const whole = section.complete === true && section.partial !== true && (section.unavailable ?? []).length === 0
    return snapshotOf(workloadEntries(section), whole, workloadAuthority(section))
}
