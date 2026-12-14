'use client'

import { createContext, useContext, type ReactNode } from 'react'
import { httpSectionTransport } from './section-http'
import type { SectionTransport } from './section-model'

const SectionTransportContext = createContext<SectionTransport>(httpSectionTransport)

/**
 * Replaces the transport of every section hook below it. Tests and previews use it to serve fixtures; the
 * application needs no provider and reads the section API.
 * @param props.transport Transport the hooks below read from.
 */
export function SectionTransportProvider({
    transport,
    children,
}: {
    transport: SectionTransport
    children: ReactNode
}) {
    return <SectionTransportContext.Provider value={transport}>{children}</SectionTransportContext.Provider>
}

/** Transport the section hooks read from. */
export function useSectionTransport(): SectionTransport {
    return useContext(SectionTransportContext)
}
