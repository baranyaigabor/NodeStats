import { PORTS } from '../../../../infrastructure/e2e-fleet/config.mjs'

const MAILBOX = `http://127.0.0.1:${PORTS.mailHttp}`
const POLL_ATTEMPTS = 40
const POLL_INTERVAL_MS = 250
const MAIL_POLL_MS = 2000
const CODE_PATTERN = /\b\d{6}\b/

async function listMessages() {
    const response = await fetch(`${MAILBOX}/api/v1/messages`)
    const { messages } = await response.json()
    return messages
}

/**
 * Lists the ids of every message currently in the bed mailbox, so a later read can ignore older mail.
 *
 * @returns {Promise<Set<string>>} The known message ids.
 */
export async function knownMessageIds() {
    return new Set((await listMessages()).map((message) => message.ID))
}

/**
 * Waits for a new sign-in code mail to the address and returns the six-digit code.
 *
 * @param {string} address Recipient address.
 * @param {Set<string>} known Message ids that existed before the code was requested.
 * @returns {Promise<string>} The code.
 */
export async function readSignInCode(address, known) {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
        const match = (await listMessages()).find(
            (message) =>
                !known.has(message.ID) &&
                message.Subject.includes('sign-in code') &&
                message.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()),
        )
        if (match) {
            const { Text } = await (await fetch(`${MAILBOX}/api/v1/message/${match.ID}`)).json()
            const code = CODE_PATTERN.exec(Text ?? '')?.[0]
            if (code) return code
        }
        await new Promise((done) => setTimeout(done, POLL_INTERVAL_MS))
    }
    throw new Error(`No sign-in code mail arrived for ${address}`)
}

/**
 * Waits for a new mail whose subject and text match and returns its subject and text.
 *
 * @param {object} filter What the mail has to match.
 * @param {Set<string>} filter.known Message ids that existed before the action under test.
 * @param {string} filter.subject Text the subject has to contain.
 * @param {string} filter.text Text the body has to contain.
 * @param {number} [filter.timeoutMs] How long to wait.
 * @returns {Promise<{ subject: string, text: string }>} The first matching mail.
 */
export async function waitForMail({ known, subject, text, timeoutMs = 180_000 }) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        for (const message of await listMessages()) {
            if (known.has(message.ID) || !message.Subject.includes(subject)) continue
            const { Text } = await (await fetch(`${MAILBOX}/api/v1/message/${message.ID}`)).json()
            if ((Text ?? '').includes(text)) return { subject: message.Subject, text: Text }
        }
        await new Promise((done) => setTimeout(done, MAIL_POLL_MS))
    }
    throw new Error(`No mail with subject "${subject}" and text "${text}" arrived`)
}
