import { test as base, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

const test = base.extend({
    page: async ({ page }, use) => {
        const errors = []
        page.on('pageerror', (error) => errors.push(error.message))
        await use(page)
        expect(errors, 'No uncaught browser errors').toEqual([])
    },
})
const password = 'Disposable-browser-password-2026!'
const email = () => `browser-${randomUUID()}@example.test`
async function register(page, address) {
    await page.goto('/register')
    await page.getByLabel('Name', { exact: true }).fill('Browser Tester')
    await page.getByLabel('Email', { exact: true }).fill(address)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByLabel('Confirm password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Create account', exact: true }).click()
    await expect(page).toHaveURL(new URL('/', process.env.TEST_APP_URL).toString())
    await expect(page.getByRole('heading', { name: 'Connect your first node' })).toBeVisible()
}
async function openProfile(page) {
    await page
        .getByRole('navigation', { name: 'Account navigation' })
        .getByRole('link', { name: 'Profile', exact: true })
        .click()
    await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible()
}
async function logout(page) {
    if (new URL(page.url()).pathname !== '/profile') await openProfile(page)
    await page.getByRole('button', { name: 'Log out', exact: true }).click()
    await expect(page).toHaveURL(/\/login$/)
}
async function login(page, address, secret = password) {
    await page.goto('/login')
    await page.getByLabel('Email', { exact: true }).fill(address)
    await page.getByLabel('Password', { exact: true }).fill(secret)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
}
async function noOverflow(page) {
    expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        'Page must fit the viewport',
    ).toBe(true)
}

test('home navigation, protected routes, and responsive layout', async ({ page }) => {
    await page.goto('/')
    await expect(page).toHaveURL(/\/login\?redirectTo=%2F$/)
    await expect(page.getByRole('link', { name: 'NodeStats home' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible()
    await noOverflow(page)
    await page.getByRole('link', { name: 'New to NodeStats? Create an account', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeVisible()
    await noOverflow(page)
    await page.goto('/profile')
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Fprofile$/)
    await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible()
    await noOverflow(page)
})

test('register, edit name, change password, and return to the same workspace', async ({ page }) => {
    const address = email()
    await register(page, address)
    await noOverflow(page)
    await openProfile(page)
    await expect(page.getByText(address, { exact: true })).toBeVisible()
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Browser Tester')
    await page.getByLabel('Name', { exact: true }).fill('Updated Browser Tester')
    await page.getByRole('button', { name: 'Save name', exact: true }).click()
    await expect(page.getByText('Name updated.', { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Updated Browser Tester')
    const newPassword = password + '-changed'
    await page.getByLabel('Current password', { exact: true }).fill(password)
    await page.getByLabel('New password', { exact: true }).fill(newPassword)
    await page.getByLabel('Confirm new password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Change password', exact: true }).click()
    await expect(page.getByText('New passwords must match.', { exact: true })).toBeVisible()
    await page.getByLabel('Confirm new password', { exact: true }).fill(newPassword)
    await page.getByRole('button', { name: 'Change password', exact: true }).click()
    await expect(page.getByText('Password changed.', { exact: true })).toBeVisible()
    await logout(page)
    expect((await page.request.get('/api/users/me')).status()).toBe(401)
    await login(page, address)
    await expect(page.getByText('Invalid email or password', { exact: true })).toBeVisible()
    await login(page, address, newPassword)
    await expect(page.getByRole('heading', { name: 'Connect your first node' })).toBeVisible()
    await openProfile(page)
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Updated Browser Tester')
})

test('the inherited upload integration serves and removes an account image when enabled', async ({ page }) => {
    const { features } = await (await page.request.get('/api/config')).json()
    test.skip(!features.uploads, 'Profile image storage is disabled for this deployment.')
    await register(page, email())
    const buffer = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFElEQVQYlWNwaPiPBzGMSjdgCRYAdTWunQSoRsgAAAAASUVORK5CYII=',
        'base64',
    )
    const upload = await page.request.post('/api/profile-images/optimize', {
        multipart: { file: { name: 'avatar.png', mimeType: 'image/png', buffer } },
    })
    expect(upload.ok()).toBe(true)
    const { key } = await upload.json()
    const response = await page.request.patch('/api/users/me', { data: { imageKey: key } })
    expect(response.ok()).toBe(true)
    const profile = await response.json()
    expect(profile.profileImage).toContain('/api/files/images/profile-images/')
    expect((await page.request.get(profile.profileImage)).status()).toBe(200)
    const remove = await page.request.patch('/api/users/me', { data: { imageKey: null } })
    expect((await remove.json()).profileImage).toBeNull()
})

test('password reset email, confirmation validation, new login and single-use token', async ({ page, request }) => {
    const { features } = await (await request.get('/api/config')).json()
    test.skip(!features.passwordReset, 'Password reset email is disabled for this deployment.')
    const address = email()
    await register(page, address)
    await logout(page)
    await page.getByRole('link', { name: 'Forgot password?', exact: true }).click()
    await expect(page).toHaveURL(/\/forgot-password$/)
    await page.getByLabel('Email', { exact: true }).fill(address)
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click()
    await expect(
        page.getByText('If an account exists, reset instructions are on the way.', {
            exact: true,
        }),
    ).toBeVisible()
    let message
    await expect
        .poll(async () => {
            const response = await request.get(`${process.env.TEST_MAIL_URL}/api/v1/messages`)
            message = (await response.json()).messages.find((m) => m.To.some((t) => t.Address === address))
            return Boolean(message)
        })
        .toBe(true)
    const response = await request.get(`${process.env.TEST_MAIL_URL}/api/v1/message/${message.ID}`)
    const detail = await response.json()
    const link = (detail.Text || detail.HTML)
        .match(/https?:[^\s<>"']+\/api\/auth\/reset-password\/[^\s<>"']+/)?.[0]
        ?.replaceAll('&amp;', '&')
    expect(link).toBeTruthy()
    expect(new URL(link).origin).toBe(new URL(process.env.TEST_APP_URL).origin)
    await page.goto(link)
    const resetUrl = page.url()
    await page.getByLabel('New password', { exact: true }).fill(password + '-new')
    await page.getByLabel('Confirm password', { exact: true }).fill(password + '-different')
    await page.getByRole('button', { name: 'Update password', exact: true }).click()
    await expect(page.getByText('Passwords do not match.', { exact: true })).toBeVisible()
    await page.getByLabel('Confirm password', { exact: true }).fill(password + '-new')
    await page.getByRole('button', { name: 'Update password', exact: true }).click()
    await expect(page.getByText('Your password has been updated.', { exact: true })).toBeVisible()
    await login(page, address)
    await expect(page.getByText('Invalid email or password', { exact: true })).toBeVisible()
    await login(page, address, password + '-new')
    await expect(page.getByRole('heading', { name: 'Connect your first node' })).toBeVisible()
    await logout(page)
    await page.goto(resetUrl)
    await page.getByLabel('New password', { exact: true }).fill(password + '-again')
    await page.getByLabel('Confirm password', { exact: true }).fill(password + '-again')
    await page.getByRole('button', { name: 'Update password', exact: true }).click()
    await expect(
        page.getByText('Could not reset your password. Please request a new link.', { exact: true }),
    ).toBeVisible()
})

test('registration validation and invalid reset links are actionable', async ({ page }) => {
    await page.goto('/register')
    await page.getByLabel('Name', { exact: true }).fill('Validation Test')
    await page.getByLabel('Email', { exact: true }).fill(email())
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByLabel('Confirm password', { exact: true }).fill(password + 'different')
    await page.getByRole('button', { name: 'Create account', exact: true }).click()
    await expect(page.getByText('Passwords do not match.', { exact: true })).toBeVisible()
    await page.goto('/reset-password')
    await expect(page.getByText(/This reset link is invalid or expired/)).toBeVisible()
    await page.getByRole('link', { name: 'Request a new link', exact: true }).click()
    await expect(page).toHaveURL(/\/forgot-password$/)
})

test('failed name updates preserve edits and keep the profile usable', async ({ page, context }) => {
    await register(page, email())
    await openProfile(page)
    const name = page.getByLabel('Name', { exact: true })
    const save = page.getByRole('button', { name: 'Save name', exact: true })
    await name.fill('Edited name')
    await page.route('**/api/users/me', (route) =>
        route.fulfill({ status: 502, contentType: 'text/plain', body: 'upstream proxy unavailable' }),
    )
    await save.click()
    await expect(page.getByText('Request failed with status 502', { exact: true })).toBeVisible()
    await expect(name).toHaveValue('Edited name')
    await page.unroute('**/api/users/me')
    await page.route('**/api/users/me', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ unexpected: true }) }),
    )
    await save.click()
    await expect(page.getByText('Invalid server response', { exact: true })).toBeVisible()
    await page.unroute('**/api/users/me')
    await context.setOffline(true)
    try {
        await save.click()
        await expect(page.getByText('Device is offline', { exact: true })).toBeVisible()
        await expect(save).toBeEnabled()
    } finally {
        await context.setOffline(false)
    }
    await save.click()
    await expect(page.getByText('Name updated.', { exact: true })).toBeVisible()
})

test('a stalled profile request times out and leaves the form usable', async ({ page }) => {
    await register(page, email())
    await openProfile(page)
    await page.route('**/api/users/me', async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue()
        // Leave the request unanswered to exercise the API deadline.
    })
    const save = page.getByRole('button', { name: 'Save name', exact: true })
    await save.click()
    await expect(page.getByText('Request timed out', { exact: true })).toBeVisible({ timeout: 20000 })
    await expect(save).toBeEnabled()
})
