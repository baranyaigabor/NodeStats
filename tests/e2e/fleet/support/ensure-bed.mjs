import { MEMBERS, agentRunning, startAgent } from '../../../../infrastructure/e2e-fleet/agents.mjs'
import { stackUp } from '../../../../infrastructure/e2e-fleet/stack.mjs'

/**
 * Playwright global setup: restarts any service of the bed and any agent of the fleet that is not running, reusing
 * the existing builds. Shared hosts are used by other people too, so an agent can be stopped from outside.
 *
 * @returns {Promise<void>} Resolves once the dashboard answers through the proxy.
 */
export default async function ensureBed() {
    process.env.E2E_FLEET_SKIP_BUILD = '1'
    await stackUp()
    for (const member of MEMBERS) {
        if (!agentRunning(member)) startAgent(member)
    }
}
