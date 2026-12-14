import type {
    NodeControlStatus,
    NodeCapabilityStatus,
    SelfUpdateArgs,
    UpdateJobStatus,
    UpdateJobView,
} from '@fullstack-starter/shared'
import { monitor } from './data'
import { updateCommandBody } from './node-update'

/** The capability view and the latest update of one node. */
export type NodeUpdateState = { status: NodeCapabilityStatus; job: UpdateJobStatus | null }

const nodePath = (nodeId: string) => '/nodes/' + encodeURIComponent(nodeId)

/** Reads what the agent reports about itself and the latest remote update of a node. */
export async function readNodeUpdate(nodeId: string, signal?: AbortSignal): Promise<NodeUpdateState> {
    const [control, update] = await Promise.all([
        monitor<NodeControlStatus>(nodePath(nodeId) + '/control', 'GET', undefined, signal),
        monitor<UpdateJobView>(nodePath(nodeId) + '/update', 'GET', undefined, signal),
    ])
    return { status: control.capabilities, job: update.job }
}

/**
 * Asks the agent of a node to update. A repeated request with the same id is answered with the first command.
 * Resolves with the id of the request once the server accepted it.
 */
export async function requestNodeUpdate(
    nodeId: string,
    args: SelfUpdateArgs,
    requestId: string = crypto.randomUUID(),
): Promise<string> {
    await monitor(nodePath(nodeId) + '/commands', 'POST', updateCommandBody(args, requestId))
    return requestId
}
