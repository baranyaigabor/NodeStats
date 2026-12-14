'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import { LogViewerController, type LogViewerSnapshot } from './log-viewer-controller'
import { httpLogTransport } from './log-stream-transport'

/**
 * Owns the controller of one log view for the lifetime of the calling component. The component is keyed by
 * account, node and workload, so a different one gets a fresh controller and the stream of the previous one ends.
 * @param nodeId Node whose workload is read.
 * @param target Identifier of the workload log.
 * @returns The controller for commands and its current snapshot.
 */
export function useLogViewer(
    nodeId: string,
    target: string,
): { readonly controller: LogViewerController; readonly snapshot: LogViewerSnapshot } {
    const [controller] = useState(() => new LogViewerController({ transport: httpLogTransport, nodeId, target }))
    const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
    useEffect(() => {
        controller.activate()
        return () => controller.destroy()
    }, [controller])
    return { controller, snapshot }
}
