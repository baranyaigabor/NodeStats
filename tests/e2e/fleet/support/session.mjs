import { expect } from '@playwright/test'
import { readAccount } from './bed.mjs'
import { knownMessageIds, readSignInCode } from './mail.mjs'

const WORKSPACE_URL = /\/user\/[^/?#]+/
const CODE_FIELD_TIMEOUT_MS = 8000
const LOGIN_TIMEOUT_MS = 60_000

/**
 * Signs the throw-away account in through the login form of the given origin, including the emailed code. A submit
 * that hydration swallowed is repeated on a fresh page, and the newest code mail is the one that is used.
 *
 * @param {import('@playwright/test').Page} page Browser page.
 * @param {string} origin Dashboard origin to sign in on.
 * @returns {Promise<void>} Resolves once the dashboard is shown.
 */
export async function signIn(page, origin) {
    const { email, password } = readAccount()
    const known = await knownMessageIds()
    const firstDigit = page.getByLabel('Digit 1 of 6')
    await expect(async () => {
        await page.goto(`${origin}/login`)
        await page.getByLabel('Email', { exact: true }).fill(email)
        await page.getByLabel('Password', { exact: true }).fill(password)
        await page.getByRole('button', { name: 'Log in', exact: true }).click()
        await expect(firstDigit).toBeEnabled({ timeout: CODE_FIELD_TIMEOUT_MS })
    }).toPass({ timeout: LOGIN_TIMEOUT_MS })
    await firstDigit.fill(await readSignInCode(email, known))
    await page.getByRole('button', { name: 'Verify and log in' }).click()
    await expect(page).toHaveURL(WORKSPACE_URL)
    await page.waitForLoadState('load')
}
