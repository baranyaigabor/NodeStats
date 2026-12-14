import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { artifactFileName, feedFileName, generateSigningKey, writeTestFeed } from './sign-test-feed.mjs'

async function withDirectory(body) {
    const directory = await mkdtemp(join(tmpdir(), 'signed-feed-'))
    try {
        return await body(directory)
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

test('the feed carries a signature the published key verifies and the exact hash of every artifact', async () => {
    await withDirectory(async (directory) => {
        const key = generateSigningKey()
        const binary = join(directory, 'source')
        await writeFile(binary, 'agent build')
        const out = join(directory, 'out')
        const { feed, publicHex } = await writeTestFeed({
            directory: out,
            version: '0.2.6',
            privatePem: key.privatePem,
            artifacts: { 'linux-x64': binary, 'windows-x64': binary },
        })
        assert.equal(publicHex, key.publicHex)
        const envelope = JSON.parse(await readFile(feed, 'utf8'))
        const publicKey = createPublicKey({
            key: Buffer.from('302a300506032b6570032100' + key.publicHex, 'hex'),
            format: 'der',
            type: 'spki',
        })
        assert.equal(
            verify(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, 'hex')),
            true,
        )
        const payload = JSON.parse(envelope.payload)
        assert.equal(payload.schema, 1)
        assert.equal(payload.cli.version, '0.2.6')
        assert.deepEqual(payload.cli.artifacts['linux-x64'], {
            file: 'nodestats-agent-0.2.6-linux-x64',
            size: 11,
            sha256: createHash('sha256').update('agent build').digest('hex'),
        })
        assert.equal(payload.cli.artifacts['windows-x64'].file, 'nodestats-agent-0.2.6-windows-x64.exe')
        assert.equal(await readFile(join(out, 'nodestats-agent-0.2.6-linux-x64'), 'utf8'), 'agent build')
    })
})

test('other channels use their own feed file name', () => {
    assert.equal(feedFileName('stable'), 'nodestats-updates-v1.json')
    assert.equal(feedFileName('beta'), 'nodestats-updates-v1-beta.json')
    assert.equal(artifactFileName('1.2.3', 'macos-arm64'), 'nodestats-agent-1.2.3-macos-arm64')
})

test('malformed versions, channels and artifact names are refused', async () => {
    await withDirectory(async (directory) => {
        const key = generateSigningKey()
        const binary = join(directory, 'source')
        await writeFile(binary, 'x')
        const base = {
            directory: join(directory, 'out'),
            privatePem: key.privatePem,
            artifacts: { 'linux-x64': binary },
        }
        await assert.rejects(writeTestFeed({ ...base, version: '1.2' }), /major.minor.patch/)
        await assert.rejects(writeTestFeed({ ...base, version: '1.2.3', channel: '../x' }), /channel/)
        await assert.rejects(
            writeTestFeed({ ...base, version: '1.2.3', artifacts: { 'linux-mips': binary } }),
            /os-arch/,
        )
        await assert.rejects(writeTestFeed({ ...base, version: '1.2.3', artifacts: {} }), /os-arch/)
    })
})
