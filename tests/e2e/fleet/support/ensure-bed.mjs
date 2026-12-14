import { stackUp } from '../../../../infrastructure/e2e-fleet/stack.mjs'

/**
 * Playwright global setup: restarts any service of the bed that is not running, reusing the existing builds.
 *
 * @returns {Promise<void>} Resolves once the dashboard answers through the proxy.
 */
export default async function ensureBed() {
    process.env.E2E_FLEET_SKIP_BUILD = '1'
    await stackUp()
}
