import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PORTS, statePath } from './config.mjs'
import { mustRun } from './process-tools.mjs'

const CERTIFICATE_LIFETIME_DAYS = '1'
const CERTIFICATE_FILE = statePath('tls', 'probe.crt')
const KEY_FILE = statePath('tls', 'probe.key')

/**
 * Creates the self-signed certificate of the probe, valid for one day so a certificate expiry check has something to report.
 *
 * @returns {void}
 */
export function createProbeCertificate() {
    mkdirSync(dirname(CERTIFICATE_FILE), { recursive: true })
    mustRun('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        CERTIFICATE_LIFETIME_DAYS,
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout',
        KEY_FILE,
        '-out',
        CERTIFICATE_FILE,
    ])
}

/**
 * Starts the HTTPS probe target with the short lived certificate on the loopback interface.
 *
 * @returns {import('node:https').Server} The listening server.
 */
export function startTlsProbe() {
    createProbeCertificate()
    const server = createServer(
        { cert: readFileSync(CERTIFICATE_FILE), key: readFileSync(KEY_FILE) },
        (_, response) => {
            response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
        },
    )
    server.listen(PORTS.tlsProbe, '127.0.0.1')
    return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startTlsProbe()
