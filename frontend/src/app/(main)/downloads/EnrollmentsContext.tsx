'use client'

import { createContext, useContext, type ReactNode } from 'react'
import { useEnrollmentsState, type EnrollmentsState } from './use-enrollments-state'

const EnrollmentsContext = createContext<EnrollmentsState | null>(null)

/** Shares one set of enrollment requests and one clock between every install panel of the page. */
export function EnrollmentsProvider({ children }: { children: ReactNode }) {
    const state = useEnrollmentsState()
    return <EnrollmentsContext value={state}>{children}</EnrollmentsContext>
}

/** Reads the enrollments shared by the surrounding provider. */
export function useEnrollments(): EnrollmentsState {
    const state = useContext(EnrollmentsContext)
    if (!state) throw new Error('useEnrollments must be used inside an EnrollmentsProvider')
    return state
}
