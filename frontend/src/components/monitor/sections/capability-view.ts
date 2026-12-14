/**
 * The `capabilities` entry of a panel declaration. The server does not store a `capabilities` section, because
 * what a node may do lives in its capability view (`NodeCapabilityStatus`, the answer of `GET
 * /monitor/nodes/:id/control`). A panel that declares the name therefore reads no section: the host passes the
 * capability view as the `capabilities` prop, leaves the name out of the sections, and never lists it as a section
 * that was not reported. The declaration also says that the panel explains a missing section itself, so the host
 * mounts it without data.
 * @module
 */
import type { SectionPanelDefinition } from './section-types'

/** Name that stands for the capability view of the node in `sectionNames`. */
export const CAPABILITY_VIEW_SECTION = 'capabilities'

type Declaration = Pick<SectionPanelDefinition, 'sectionNames'>

/**
 * Names of the sections the host reads for a panel, without the capability view.
 * @param definition Declaration of the panel.
 */
export function storedSectionNames(definition: Declaration): readonly string[] {
    return definition.sectionNames.filter((name) => name !== CAPABILITY_VIEW_SECTION)
}

/**
 * Whether the panel reads the capability view and so explains a missing section itself.
 * @param definition Declaration of the panel.
 */
export function readsCapabilityView(definition: Declaration): boolean {
    return definition.sectionNames.includes(CAPABILITY_VIEW_SECTION)
}
