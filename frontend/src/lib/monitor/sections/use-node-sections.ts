'use client'

import { useMemo } from 'react'
import { pollDelayMs } from './section-freshness'
import type { NodeSection } from './section-model'
import { createPoller } from './section-poller'
import { toSectionResource, toSectionsResource, type SectionResource, type SectionsResource } from './section-resource'
import { useSectionTransport } from './SectionTransportContext'
import {
    useAccountScope,
    usePollerState,
    usePollSettings,
    useScopedPoller,
    type SectionHookOptions,
} from './use-polled-sections'

/**
 * Reads every section a node has reported and keeps them fresh. The cadence follows the refresh interval of
 * the visible node, nothing is read while the workspace is hidden, a failed refresh keeps the last answer, and
 * a different account or node starts from an empty state.
 * @param nodeId Node whose sections are read.
 * @param options Polling options. `local` reads the local desktop machine instead of a paired node.
 */
export function useNodeSections(nodeId: string, options: SectionHookOptions = {}): SectionsResource {
    const transport = useSectionTransport(options.local)
    const account = useAccountScope()
    const { settings, enabled } = usePollSettings(options)
    const poller = useScopedPoller([transport, account, nodeId], () =>
        createPoller<readonly NodeSection[]>({
            load: (signal) => transport.list(nodeId, signal),
            nextDelayMs: (sections) => pollDelayMs(settings.refreshMs(), sections),
            baseDelayMs: settings.baseDelayMs,
        }),
    )
    const state = usePollerState(poller, enabled)
    return useMemo(() => toSectionsResource(state), [state])
}

/**
 * Reads one section of a node and keeps it fresh. A section the host never reported reads as `unknown`. The
 * cadence follows the refresh interval of the visible node but never outpaces the section itself.
 * @param nodeId Node whose section is read.
 * @param name Name of the section, for example `cpuTopology`.
 * @param options Polling options.
 */
export function useNodeSection(nodeId: string, name: string, options: SectionHookOptions = {}): SectionResource {
    const transport = useSectionTransport(options.local)
    const account = useAccountScope()
    const { settings, enabled } = usePollSettings(options)
    const poller = useScopedPoller([transport, account, nodeId, name], () =>
        createPoller<NodeSection>({
            load: (signal) => transport.read(nodeId, name, signal),
            nextDelayMs: (section) => pollDelayMs(settings.refreshMs(), [section]),
            baseDelayMs: settings.baseDelayMs,
        }),
    )
    const state = usePollerState(poller, enabled)
    return useMemo(() => toSectionResource(state), [state])
}
