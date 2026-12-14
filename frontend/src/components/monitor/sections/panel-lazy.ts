/**
 * Lazy components of the registered panels. The component of a panel is loaded the first time the panel has
 * data to show, and a failed load can be retried.
 * @module
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import type { SectionPanelDefinition, SectionPanelProps } from './section-types'

type LazyPanel = LazyExoticComponent<ComponentType<SectionPanelProps>>

const cache = new WeakMap<SectionPanelDefinition, LazyPanel>()

/**
 * Returns the lazy component of a panel. Every panel is wrapped once, so remounting does not load it again.
 * @param definition The panel.
 */
export function lazyPanelComponent(definition: SectionPanelDefinition): LazyPanel {
    const cached = cache.get(definition)
    if (cached) return cached
    const created = lazy(definition.component)
    cache.set(definition, created)
    return created
}

/**
 * Forgets the lazy component of a panel, so the next render loads it again. React caches a failed load
 * for good, which is why a retry needs a new wrapper.
 * @param definition The panel.
 */
export function resetLazyPanel(definition: SectionPanelDefinition): void {
    cache.delete(definition)
}
