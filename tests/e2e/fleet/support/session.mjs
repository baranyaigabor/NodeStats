import { expect } from '@playwright/test'
import { readAccount } from './bed.mjs'
import { knownMessageIds, readSignInCode } from './mail.mjs'

const WORKSPACE_URL = /\/user\/[^/?#]+/

/**
 * Signs the throw-away account in through the login form of the given origin, including the emailed code.
 *
 * @param {import('@playwright/test').Page} page Browser page.
 * @param {string} origin Dashboard origin to sign in on.
 * @returns {Promise<void>} Resolves once the dashboard is shown.
 */
export async function signIn(page, origin) {
    const { email, password } = readAccount()
    const known = await knownMessageIds()
    await page.goto(`${origin}/login`)
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
    const firstDigit = page.getByLabel('Digit 1 of 6')
    await expect(firstDigit).toBeEnabled()
    await firstDigit.fill(await readSignInCode(email, known))
    await page.getByRole('button', { name: 'Verify and log in' }).click()
    await expect(page).toHaveURL(WORKSPACE_URL)
    await page.waitForLoadState('load')
}
