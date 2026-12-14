'use client'

import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { localSectionTransport } from './section-local'
import { httpSectionTransport } from './section-http'
import type { SectionTransport } from './section-model'

interface SectionTransports {
    readonly remote: SectionTransport
    readonly local: SectionTransport
}

const SectionTransportContext = createContext<SectionTransports>({
    remote: httpSectionTransport,
    local: localSectionTransport,
})

/**
 * Replaces the transports of every section hook below it. Tests and previews use it to serve fixtures; the
 * application needs no provider and reads the section API, and the desktop shell for the local machine.
 * @param props.transport Transport that serves paired nodes.
 * @param props.localTransport Transport that serves the local desktop machine. Defaults to the desktop shell.
 */
export function SectionTransportProvider({
    transport,
    localTransport = localSectionTransport,
    children,
}: {
    transport: SectionTransport
    localTransport?: SectionTransport
    children: ReactNode
}) {
    const value = useMemo(() => ({ remote: transport, local: localTransport }), [transport, localTransport])
    return <SectionTransportContext.Provider value={value}>{children}</SectionTransportContext.Provider>
}

/**
 * Transport the section hooks read from.
 * @param local Whether the node is the local desktop machine instead of a paired node.
 */
export function useSectionTransport(local = false): SectionTransport {
    const transports = useContext(SectionTransportContext)
    return local ? transports.local : transports.remote
}
