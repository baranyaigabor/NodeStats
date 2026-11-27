import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const accountId = '0123456789abcdef0123456789abcdef'
const tunnelId = '11111111-2222-3333-4444-555555555555'
const teamName = 'test-team'
const aud = 'a1'.repeat(32)

async function runProvisioner(apiBaseUrl, env = {}) {
    const child = spawn(process.execPath, ['infrastructure/cloudflare-tunnel.mjs'], {
        cwd: new URL('..', import.meta.url),
        env: {
            ...process.env,
            APP_DOMAIN: 'app.example.com',
            APP_ENVIRONMENT: 'test',
            CLOUDFLARE_ACCOUNT_ID: accountId,
            CLOUDFLARE_API_TOKEN: 'test-api-token',
            CLOUDFLARE_API_BASE_URL: apiBaseUrl,
            CLOUDFLARE_ACCESS_TEAM_NAME: '',
            CLOUDFLARE_ACCESS_AUD: '',
            CLOUDFLARE_NATIVE_API_DOMAIN: '',
            ...env,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    })

    let stderr = ''
    child.stderr.on('data', (chunk) => {
        stderr += chunk
    })
    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    return { exitCode, stderr }
}

test('provisions a tunnel, ingress, DNS record, and private token file', async () => {
    const calls = []
    let tunnel
    let dnsRecord
    const server = createServer(async (request, response) => {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null
        calls.push({ method: request.method, url: request.url, body })

        const send = (result) => {
            response.setHeader('content-type', 'application/json')
            response.end(
                JSON.stringify({
                    success: true,
                    result,
                    result_info: { total_pages: 1 },
                }),
            )
        }

        if (request.url.startsWith('/zones?')) {
            send([{ id: 'zone-id', name: 'example.com', account: { id: accountId } }])
        } else if (request.method === 'GET' && request.url.startsWith(`/accounts/${accountId}/cfd_tunnel?`)) {
            send(tunnel ? [tunnel] : [])
        } else if (request.method === 'POST' && request.url === `/accounts/${accountId}/cfd_tunnel`) {
            tunnel = { id: tunnelId, name: body.name, config_src: 'cloudflare' }
            send(tunnel)
        } else if (
            request.method === 'PUT' &&
            request.url === `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`
        ) {
            send({ config: body.config })
        } else if (request.method === 'GET' && request.url.startsWith('/zones/zone-id/dns_records?')) {
            const hostname = new URL(request.url, 'http://example.invalid').searchParams.get('name')
            send(
                hostname === 'api.app.example.com'
                    ? []
                    : [
                          dnsRecord ?? {
                              id: 'old-a',
                              type: 'A',
                              name: 'app.example.com',
                              content: '192.0.2.1',
                              comment: 'Managed automatically by Fullstack Starter Cloudflare Tunnel',
                          },
                      ],
            )
        } else if (request.method === 'DELETE' && request.url === '/zones/zone-id/dns_records/old-a') {
            send({ id: 'old-a' })
        } else if (request.method === 'POST' && request.url === '/zones/zone-id/dns_records') {
            dnsRecord = { id: 'new-cname', ...body }
            send(dnsRecord)
        } else if (request.method === 'PUT' && request.url === '/zones/zone-id/dns_records/new-cname') {
            send(dnsRecord)
        } else if (request.method === 'GET' && request.url === `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`) {
            send('test-runtime-token-that-is-long-enough')
        } else {
            response.statusCode = 404
            response.end(
                JSON.stringify({
                    success: false,
                    errors: [{ code: 1000, message: 'Unexpected test request' }],
                }),
            )
        }
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const directory = await mkdtemp(join(tmpdir(), 'cloudflare-tunnel-test-'))
    const tokenFile = join(directory, 'tunnel-token')

    try {
        const apiBaseUrl = `http://127.0.0.1:${address.port}`
        const provision = await runProvisioner(apiBaseUrl, { CLOUDFLARE_TUNNEL_TOKEN_FILE: tokenFile })
        assert.equal(provision.exitCode, 0, provision.stderr)
        assert.equal(await readFile(tokenFile, 'utf8'), 'test-runtime-token-that-is-long-enough\n')

        const configurationPath = `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`
        const route = { hostname: 'app.example.com', service: 'http://proxy:80' }
        const fallback = { service: 'http_status:404' }
        assert.deepEqual(calls.find((call) => call.url === configurationPath)?.body.config.ingress, [route, fallback])
        assert.ok(
            calls.some(
                (call) =>
                    call.method === 'POST' &&
                    call.url === '/zones/zone-id/dns_records' &&
                    call.body.content === `${tunnelId}.cfargotunnel.com` &&
                    call.body.proxied === true,
            ),
        )

        calls.length = 0
        const reprovision = await runProvisioner(apiBaseUrl, {
            CLOUDFLARE_ACCESS_TEAM_NAME: teamName,
            CLOUDFLARE_ACCESS_AUD: aud,
            CLOUDFLARE_TUNNEL_TOKEN_FILE: join(directory, 'reprovisioned-token'),
        })
        assert.equal(reprovision.exitCode, 0, reprovision.stderr)
        assert.deepEqual(calls.find((call) => call.url === configurationPath)?.body.config.ingress, [
            { ...route, originRequest: { access: { required: true, teamName, audTag: [aud] } } },
            fallback,
        ])
        assert.ok(calls.every((call) => call.method !== 'POST'))

        calls.length = 0
        const native = await runProvisioner(apiBaseUrl, {
            CLOUDFLARE_ACCESS_TEAM_NAME: teamName,
            CLOUDFLARE_ACCESS_AUD: aud,
            CLOUDFLARE_NATIVE_API_DOMAIN: 'api.app.example.com',
            CLOUDFLARE_TUNNEL_TOKEN_FILE: join(directory, 'native-token'),
        })
        assert.equal(native.exitCode, 0, native.stderr)
        assert.deepEqual(calls.find((call) => call.url === configurationPath)?.body.config.ingress, [
            { ...route, originRequest: { access: { required: true, teamName, audTag: [aud] } } },
            { hostname: 'api.app.example.com', service: 'http://proxy:8083' },
            fallback,
        ])
        assert.ok(calls.some((call) => call.method === 'POST' && call.body.name === 'api.app.example.com'))
    } finally {
        server.close()
        await rm(directory, { recursive: true, force: true })
    }
})

test('refuses to replace an unmanaged DNS record', async () => {
    const calls = []
    const server = createServer((request, response) => {
        calls.push({ method: request.method, url: request.url })
        response.setHeader('content-type', 'application/json')

        let result
        if (request.url.startsWith('/zones?')) {
            result = [{ id: 'zone-id', name: 'example.com', account: { id: accountId } }]
        } else if (request.url.startsWith(`/accounts/${accountId}/cfd_tunnel?`)) {
            result = [
                {
                    id: tunnelId,
                    name: 'fullstack-starter-app-example-com-test',
                    config_src: 'cloudflare',
                },
            ]
        } else if (
            request.method === 'PUT' &&
            request.url === `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`
        ) {
            result = {}
        } else if (request.method === 'GET' && request.url.startsWith('/zones/zone-id/dns_records?')) {
            result = [
                {
                    id: 'customer-a',
                    type: 'A',
                    name: 'app.example.com',
                    content: '192.0.2.50',
                },
            ]
        } else {
            response.statusCode = 404
            response.end(
                JSON.stringify({
                    success: false,
                    errors: [{ code: 1000, message: 'Unexpected test request' }],
                }),
            )
            return
        }

        response.end(
            JSON.stringify({
                success: true,
                result,
                result_info: { total_pages: 1 },
            }),
        )
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()

    try {
        const { exitCode, stderr } = await runProvisioner(`http://127.0.0.1:${address.port}`)

        assert.equal(exitCode, 1)
        assert.match(stderr, /Refusing to replace unmanaged DNS records/)
        assert.equal(
            calls.some((call) => call.method === 'DELETE'),
            false,
        )
    } finally {
        server.close()
    }
})

test('rejects partial or invalid Access settings before contacting Cloudflare', async () => {
    let requests = 0
    const server = createServer((request, response) => {
        requests += 1
        response.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`

    try {
        for (const [team, audience, error] of [
            [teamName, '', /Set both CLOUDFLARE_ACCESS_TEAM_NAME and CLOUDFLARE_ACCESS_AUD/],
            ['', aud, /Set both CLOUDFLARE_ACCESS_TEAM_NAME and CLOUDFLARE_ACCESS_AUD/],
            ['test-team.cloudflareaccess.com', aud, /must be the team subdomain label/],
            [' ', ' ', /must be the team subdomain label/],
            [teamName, 'not-an-audience-tag', /must be the 64-character lowercase hex/],
            [teamName, `${aud.slice(1)}\n`, /must be the 64-character lowercase hex/],
        ]) {
            const { exitCode, stderr } = await runProvisioner(apiBaseUrl, {
                CLOUDFLARE_ACCESS_TEAM_NAME: team,
                CLOUDFLARE_ACCESS_AUD: audience,
            })
            assert.equal(exitCode, 1, stderr)
            assert.match(stderr, error)
        }
        assert.equal(requests, 0)
    } finally {
        server.close()
    }
})
