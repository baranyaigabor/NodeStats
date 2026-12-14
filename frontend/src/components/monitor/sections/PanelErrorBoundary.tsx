'use client'

import { Component, type ReactNode } from 'react'

/** Message shown in place of a panel that failed to render or to load. */
export const PANEL_FAILURE_MESSAGE = 'This panel could not be displayed.'

interface PanelErrorBoundaryProps {
    /** Id of the panel, for the log line. */
    readonly panelId: string
    readonly children: ReactNode
    /** Called before a retry, so the owner can drop what caused the failure. */
    readonly onReset?: () => void
}

interface PanelErrorBoundaryState {
    readonly failed: boolean
}

/**
 * Keeps one failing panel from taking the host detail down. A panel that throws while it renders, or whose
 * code fails to load, is replaced by a message with a retry; every other panel keeps working. Only the id of
 * the panel and the message of the error are logged, never the data of the panel.
 */
export default class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
    state: PanelErrorBoundaryState = { failed: false }

    static getDerivedStateFromError(): PanelErrorBoundaryState {
        return { failed: true }
    }

    componentDidCatch(error: Error): void {
        console.error(`Panel "${this.props.panelId}" failed: ${error.message}`)
    }

    private retry = (): void => {
        this.props.onReset?.()
        this.setState({ failed: false })
    }

    render(): ReactNode {
        if (!this.state.failed) return this.props.children
        return (
            <div className='section-failure'>
                <p role='alert' className='inline-error'>
                    {PANEL_FAILURE_MESSAGE}
                </p>
                <button type='button' className='outline-btn' onClick={this.retry}>
                    Try again
                </button>
            </div>
        )
    }
}
