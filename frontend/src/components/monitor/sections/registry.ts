/**
 * Registry of the panels that plug into the host detail.
 *
 * ## Adding a panel
 *
 * 1. Write the panel component with a default export that takes {@link SectionPanelProps}. The frame around
 *    it shows the title, the status of its sections, the loading skeleton and every empty state, so the
 *    component only draws the data.
 * 2. Declare it with {@link definePanel} in its own module and export the declaration:
 *
 *    ```ts
 *    export const memoryPanel = definePanel({
 *        id: 'memory-breakdown',
 *        title: 'Memory breakdown',
 *        group: 'memory',
 *        placement: 'node',
 *        sectionNames: ['memoryBreakdown'],
 *        component: () => import('./MemoryBreakdownPanel'),
 *    })
 *    ```
 *
 * 3. Add one line to `panels.ts`: `export * as memory from '../memory/memory-panel'`.
 *
 * Nothing else changes: not `Dashboard.tsx`, not the registry. Panels sort by navigation group, then `order`,
 * then `id`, so the order of the lines in `panels.ts` never matters. See `docs/spec/frontend-panels.md`.
 * @module
 */
import { SECTION_MAP_MAX_ENTRIES, SECTION_NAME_PATTERN } from '@fullstack-starter/shared'
import type { Group } from '../data'
import * as panelModules from './panels'
import { SECTION_PLACEMENTS, type SectionPanelDefinition, type SectionPlacement } from './section-types'

/** Sort key of a panel that sets no `order`. */
export const DEFAULT_PANEL_ORDER = 100

/** Pattern of a panel id. */
export const PANEL_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/

/** Most sections one panel may read. */
export const MAX_PANEL_SECTIONS = 8

const GROUP_RANK: Record<Group, number> = {
    cpu: 0,
    gpu: 1,
    memory: 2,
    network: 3,
    power: 4,
    temperature: 5,
    storage: 6,
    system: 7,
}

/** Thrown when a panel declaration is invalid. The unit test of the real registry surfaces it before release. */
export class PanelRegistrationError extends Error {
    constructor(panelId: string, reason: string) {
        super(`Invalid panel "${panelId}": ${reason}`)
        this.name = 'PanelRegistrationError'
    }
}

/** Read access to the registered panels. */
export interface PanelRegistry {
    /** Every panel in display order. */
    all(): readonly SectionPanelDefinition[]
    /** The panels of one placement in display order. */
    forPlacement(placement: SectionPlacement): readonly SectionPanelDefinition[]
    /** The panel with this id, if one is registered. */
    find(id: string): SectionPanelDefinition | undefined
}

/**
 * Whether a value has the shape of a panel declaration. The registry only collects such exports from
 * `panels.ts`, so a module may export helpers next to its panels.
 * @param value Any exported value.
 */
export function isPanelDefinition(value: unknown): value is SectionPanelDefinition {
    if (typeof value !== 'object' || value === null) return false
    const candidate = value as Partial<Record<keyof SectionPanelDefinition, unknown>>
    return (
        typeof candidate.id === 'string' &&
        typeof candidate.title === 'string' &&
        typeof candidate.placement === 'string' &&
        typeof candidate.component === 'function' &&
        Array.isArray(candidate.sectionNames)
    )
}

function assertValid(definition: SectionPanelDefinition): void {
    const fail = (reason: string) => {
        throw new PanelRegistrationError(definition.id, reason)
    }
    if (!PANEL_ID_PATTERN.test(definition.id)) fail('the id must be kebab case and at most 48 characters')
    if (definition.title.trim() === '') fail('the title is empty')
    if (!(SECTION_PLACEMENTS as readonly string[]).includes(definition.placement)) fail('unknown placement')
    if (!(definition.group in GROUP_RANK)) fail('unknown navigation group')
    if (definition.sectionNames.length === 0 || definition.sectionNames.length > MAX_PANEL_SECTIONS) {
        fail(`the panel must read between 1 and ${MAX_PANEL_SECTIONS} sections`)
    }
    if (!definition.sectionNames.every((name) => SECTION_NAME_PATTERN.test(name))) fail('invalid section name')
    if (new Set(definition.sectionNames).size !== definition.sectionNames.length) fail('duplicate section name')
    if (definition.order !== undefined && !Number.isFinite(definition.order)) fail('the order must be a finite number')
}

function displayOrder(left: SectionPanelDefinition, right: SectionPanelDefinition): number {
    return (
        GROUP_RANK[left.group] - GROUP_RANK[right.group] ||
        (left.order ?? DEFAULT_PANEL_ORDER) - (right.order ?? DEFAULT_PANEL_ORDER) ||
        left.id.localeCompare(right.id)
    )
}

/**
 * Builds a registry from panel declarations and rejects invalid and duplicate ones.
 * @param definitions Declarations of the panels.
 * @throws {PanelRegistrationError} When a declaration is invalid or an id appears twice.
 */
export function createPanelRegistry(definitions: readonly SectionPanelDefinition[]): PanelRegistry {
    const ids = new Set<string>()
    for (const definition of definitions) {
        assertValid(definition)
        if (ids.has(definition.id)) throw new PanelRegistrationError(definition.id, 'the id is registered twice')
        ids.add(definition.id)
    }
    if (definitions.length > SECTION_MAP_MAX_ENTRIES) {
        throw new PanelRegistrationError('*', `more than ${SECTION_MAP_MAX_ENTRIES} panels are registered`)
    }
    const sorted = [...definitions].sort(displayOrder)
    return {
        all: () => sorted,
        forPlacement: (placement) => sorted.filter((definition) => definition.placement === placement),
        find: (id) => sorted.find((definition) => definition.id === id),
    }
}

/**
 * Collects the panel declarations that modules export.
 * @param modules Namespace objects by name, as `panels.ts` exports them.
 */
export function collectPanels(
    modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): SectionPanelDefinition[] {
    return Object.values(modules).flatMap((exports) => Object.values(exports).filter(isPanelDefinition))
}

/** The registry of the application: every panel `panels.ts` registers. */
export const panelRegistry: PanelRegistry = createPanelRegistry(collectPanels(panelModules))
