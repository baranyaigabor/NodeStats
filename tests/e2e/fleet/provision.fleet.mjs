import { test, expect } from '@playwright/test'
import { saveEnrollment } from '../../../infrastructure/e2e-fleet/agents.mjs'
import { ORIGINS } from './support/bed.mjs'
import { generateInstallCommand } from './support/enrollment.mjs'
import { signIn } from './support/session.mjs'

const FLEET = [
    { member: 'mac', tab: 'macos', origin: ORIGINS.local, label: 'fleet-mac' },
    { member: 'debian', tab: 'linux', origin: ORIGINS.local, label: 'fleet-debian' },
    { member: 'windows', tab: 'windows', origin: ORIGINS.local, label: 'fleet-windows' },
    { member: 'ubuntu', tab: 'linux', origin: ORIGINS.local, label: 'fleet-ubuntu' },
]

test.describe('fleet provisioning through the dashboard', () => {
    test.skip(({ browserName }) => browserName !== 'chromium', 'The fleet is enrolled once, through Chromium')
    test.describe.configure({ mode: 'serial' })

    for (const { member, tab, origin, label } of FLEET) {
        test(`generate the install command of ${member}`, async ({ page }) => {
            await signIn(page, origin)
            const command = await generateInstallCommand(page, origin, { tab, label })
            expect(command.server).toBe(origin)
            saveEnrollment(member, command)
        })
    }
})
