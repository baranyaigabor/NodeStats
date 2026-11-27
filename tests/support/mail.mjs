import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'

export async function readTestMail(address, subjectPart) {
    const base = process.env.TEST_MAIL_URL || 'http://localhost:18025'
    for (let attempt = 0; attempt < 20; attempt++) {
        const { messages } = await (await fetch(base + '/api/v1/messages')).json()
        const match = messages.find(
            (message) =>
                message.Subject.includes(subjectPart) &&
                message.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()),
        )
        if (match) return (await fetch(base + '/api/v1/message/' + match.ID)).json()
        await setTimeout(250)
    }
    assert.fail(`Missing test email with subject containing "${subjectPart}"`)
}

export async function readSignInCode(address) {
    const { Text } = await readTestMail(address, 'sign-in code')
    const code = Text?.match(/\b\d{6}\b/)?.[0]
    assert.ok(code, 'The email must contain a six-digit code')
    return code
}

export async function readResetLink(address) {
    const { Text, HTML } = await readTestMail(address, 'password')
    const link = (Text || HTML).match(/https?:[^\s<>"']+\/api\/auth\/reset-password\/[^\s<>"']+/)?.[0]
    assert.ok(link, 'The email must contain a password reset link')
    return link.replaceAll('&amp;', '&')
}

export function responseCookies(response) {
    return response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ')
}
