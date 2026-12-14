import { createServer } from 'node:net'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const LINE_BREAK = '\r\n'
const DATA_TERMINATOR = '.'
const MAXIMUM_MESSAGE_BYTES = 1024 * 1024
const SIGN_IN_CODE_PATTERN = /\b(\d{6})\b/
const PLAIN_TEXT_MARKER = 'text/plain'
const HEADER_BODY_SEPARATOR = LINE_BREAK + LINE_BREAK

/**
 * Answers the commands of one SMTP client and returns every message it submits.
 *
 * @param {import('node:net').Socket} socket the accepted client connection
 * @param {(message: string) => void} onMessage receives the raw message with the envelope recipients in front
 */
function serveClient(socket, onMessage) {
    let recipients = []
    let collecting = null
    let buffered = ''
    const reply = (text) => socket.write(text + LINE_BREAK)

    const handleCommand = (line) => {
        const command = line.slice(0, 4).toUpperCase()
        if (command === 'RCPT') recipients.push(line.slice(line.indexOf(':') + 1).trim())
        if (command === 'DATA') {
            collecting = []
            return reply('354 End data with <CR><LF>.<CR><LF>')
        }
        if (command === 'QUIT') {
            reply('221 Bye')
            return socket.end()
        }
        reply('250 OK')
    }

    const handleDataLine = (line) => {
        if (line === DATA_TERMINATOR) {
            onMessage(`X-Envelope-To: ${recipients.join(', ')}${LINE_BREAK}${collecting.join(LINE_BREAK)}`)
            recipients = []
            collecting = null
            return reply('250 Queued')
        }
        if (collecting.join('').length < MAXIMUM_MESSAGE_BYTES) collecting.push(line)
    }

    socket.setEncoding('utf8')
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk) => {
        buffered += chunk
        let index = buffered.indexOf(LINE_BREAK)
        while (index !== -1) {
            const line = buffered.slice(0, index)
            buffered = buffered.slice(index + LINE_BREAK.length)
            if (collecting) handleDataLine(line)
            else handleCommand(line)
            index = buffered.indexOf(LINE_BREAK)
        }
    })
    reply('220 compat-sink ESMTP')
}

/**
 * Starts an SMTP server that accepts every message and stores it as one file.
 *
 * @param {{ port: number, spoolDirectory: string }} options where to listen and where to store the messages
 * @returns {import('node:net').Server} the listening server
 */
export function startSmtpSink({ port, spoolDirectory }) {
    mkdirSync(spoolDirectory, { recursive: true })
    let counter = readdirSync(spoolDirectory).length
    const server = createServer((socket) =>
        serveClient(socket, (message) => {
            counter += 1
            writeFileSync(join(spoolDirectory, `${String(counter).padStart(6, '0')}.eml`), message)
        }),
    )
    server.listen(port, '127.0.0.1')
    return server
}

/**
 * Counts the messages the sink stored so far.
 *
 * @param {string} spoolDirectory the directory the sink stores messages in
 * @returns {number} how many messages exist
 */
export function spooledMessageCount(spoolDirectory) {
    return readdirSync(spoolDirectory).length
}

/**
 * Reads the six digit sign-in code of the newest message to `address` that arrived after `knownCount` messages.
 *
 * @param {string} spoolDirectory the directory the sink stores messages in
 * @param {string} address the recipient the code was sent to
 * @param {number} knownCount how many messages existed before the code was requested
 * @returns {string | null} the code, or null while no new message for the address exists
 */
export function newestSignInCode(spoolDirectory, address, knownCount) {
    const files = readdirSync(spoolDirectory).sort().slice(knownCount).reverse()
    for (const file of files) {
        const message = readFileSync(join(spoolDirectory, file), 'utf8')
        if (!message.toLowerCase().includes(address.toLowerCase())) continue
        const textStart = message.indexOf(PLAIN_TEXT_MARKER)
        const bodyStart = message.indexOf(HEADER_BODY_SEPARATOR, textStart)
        const body = textStart === -1 || bodyStart === -1 ? message : message.slice(bodyStart)
        return body.match(SIGN_IN_CODE_PATTERN)?.[1] ?? null
    }
    return null
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const { values } = parseArgs({ options: { port: { type: 'string' }, spool: { type: 'string' } } })
    startSmtpSink({ port: Number(values.port), spoolDirectory: values.spool })
}
