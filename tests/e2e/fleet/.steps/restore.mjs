import { generateInstallCommand } from '../support/enrollment.mjs'
import { reenrollAgent } from '../../../../infrastructure/e2e-fleet/agents.mjs'
export default async ({ page }) => {
    const c = await generateInstallCommand(page, 'http://127.0.0.1:41800', { tab: 'macos', label: 'fleet-mac' })
    await reenrollAgent('mac', c)
    console.log('restored')
}
