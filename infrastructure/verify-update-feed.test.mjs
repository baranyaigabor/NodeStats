import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { checksummedGroups, downloadsManifest } from '../frontend/src/app/(main)/downloads/download-files.ts'
import { generateSigningKey } from './sign-test-feed.mjs'
import { main, verifyUpdateFeed } from './verify-update-feed.mjs'

const run = promisify(execFile)
const NGINX_CONFIG = new URL('../proxy/nginx.conf', import.meta.url)
const SIGN_SCRIPT = new URL('./sign-updates.mjs', import.meta.url).pathname
const SOURCE = { collectorRelease: '0.3.0-0123456789ab', desktopRelease: '0.3.1' }
const GROUP = checksummedGroups(downloadsManifest(SOURCE)).desktop
const FEED = 'nodestats-desktop-updates-v1.json'
const sha256 = (content) => createHash('sha256').update(content).digest('hex')
const contentOf = (file) => `installer ${file}`

async function withRelease(body, { version = SOURCE.desktopRelease, key = generateSigningKey() } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'verify-update-feed-'))
    try {
        for (const file of GROUP.files) {
            await writeFile(join(directory, file), contentOf(file))
            await writeFile(join(directory, file.replace(SOURCE.desktopRelease, version)), contentOf(file))
        }
        await writeFile(
            join(directory, GROUP.checksumFile),
            GROUP.files.map((file) => `${sha256(contentOf(file))}  ./${file}`).join('\n') + '\n',
        )
        const keyFile = join(directory, 'signing-key.pem')
        await writeFile(keyFile, key.privatePem)
        await run(process.execPath, [SIGN_SCRIPT, directory, version, '--desktop-only'], {
            env: {
                ...process.env,
                NODESTATS_UPDATE_PUBLIC_KEY: key.publicHex,
                NODESTATS_UPDATE_PRIVATE_KEY_FILE: keyFile,
            },
        })
        return await body({ directory, key })
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

const verify = ({ directory, key }, overrides = {}) =>
    verifyUpdateFeed({ directory, publicKey: key.publicHex, ...SOURCE, ...overrides })

function capture() {
    const lines = { log: [], error: [] }
    return { lines, output: { log: (line) => lines.log.push(line), error: (line) => lines.error.push(line) } }
}

test('a feed signed by sign-updates for the installers of the page verifies', async () => {
    await withRelease(async (release) => {
        const { checked, problems } = await verify(release)
        assert.deepEqual(problems, [])
        assert.deepEqual(checked.map(({ file }) => file).sort(), [...GROUP.files].sort())
        assert.equal(checked[0].sha256, sha256(contentOf(checked[0].file)))
    })
})

test('the signature of another key is refused', async () => {
    await withRelease(async (release) => {
        const { problems } = await verify(release, { publicKey: generateSigningKey().publicHex })
        assert.deepEqual(problems, ['the signature does not verify with the given public key'])
    })
})

test('a payload edited after signing is refused', async () => {
    await withRelease(async (release) => {
        const path = join(release.directory, FEED)
        const envelope = JSON.parse(await readFile(path, 'utf8'))
        envelope.payload = envelope.payload.replace('"0.3.1"', '"9.9.9"')
        await writeFile(path, JSON.stringify(envelope))
        const { problems } = await verify(release)
        assert.deepEqual(problems, ['the signature does not verify with the given public key'])
    })
})

test('an installer changed after signing is reported by its hash or its size', async () => {
    await withRelease(async (release) => {
        const [sameSize, otherSize] = GROUP.files
        await writeFile(join(release.directory, sameSize), 'x'.repeat(contentOf(sameSize).length))
        await writeFile(join(release.directory, otherSize), 'replaced after signing')
        const { problems } = await verify(release)
        assert.equal(problems.length, 2)
        assert.match(problems[0], new RegExp(`^the feed lists ${sha256(contentOf(sameSize))} for ${sameSize}`))
        assert.match(problems[1], new RegExp(`^the feed lists ${contentOf(otherSize).length} bytes for ${otherSize}`))
    })
})

test('a checksum list that disagrees with the feed is reported', async () => {
    await withRelease(async (release) => {
        const file = GROUP.files[1]
        const path = join(release.directory, GROUP.checksumFile)
        const text = await readFile(path, 'utf8')
        await writeFile(path, text.replace(sha256(contentOf(file)), sha256('other')))
        const { problems } = await verify(release)
        assert.equal(problems.length, 1)
        assert.match(problems[0], new RegExp(`^${GROUP.checksumFile} lists ${sha256('other')} for ${file}`))
    })
})

test('a missing installer and a missing checksum list are reported', async () => {
    await withRelease(async (release) => {
        await rm(join(release.directory, GROUP.files[2]))
        await rm(join(release.directory, GROUP.checksumFile))
        const { problems } = await verify(release)
        assert.deepEqual(problems, [
            `checksum list ${GROUP.checksumFile} is missing in ${release.directory}`,
            `${GROUP.files[2]} is missing in ${release.directory}`,
        ])
    })
})

test('a feed of another desktop version is refused', async () => {
    await withRelease(
        async (release) => {
            const { problems } = await verify(release)
            assert.ok(problems.includes('the feed announces 0.2.9 instead of 0.3.1'))
            assert.ok(problems.some((problem) => problem.includes('the page links')))
        },
        { version: '0.2.9' },
    )
})

test('a missing feed and an unusable public key are reported without throwing', async () => {
    await withRelease(async (release) => {
        await rm(join(release.directory, FEED))
        assert.match((await verify(release)).problems[0], /feed .* is missing$/)
        assert.deepEqual((await verify(release, { publicKey: 'abc' })).problems, [
            'the public key must be 64 hexadecimal characters',
        ])
    })
})

test('the command line exits 0 for a good feed, 1 for a bad one and 2 for bad usage', async () => {
    await withRelease(async ({ directory, key }) => {
        const environment = { NODESTATS_UPDATE_PUBLIC_KEY: key.publicHex }
        const good = capture()
        assert.equal(await main(['--dir', directory], good.output, environment), 0)
        assert.match(good.lines.log.at(-1), /is signed by the given key and describes 6 installer\(s\) of 0\.3\.1$/)

        const bad = capture()
        const other = { NODESTATS_UPDATE_PUBLIC_KEY: generateSigningKey().publicHex }
        assert.equal(await main(['--dir', directory], bad.output, other), 1)
        assert.match(bad.lines.error[0], /^FAIL {2}the signature does not verify/)

        const usage = capture()
        assert.equal(await main(['--dir', directory], usage.output, {}), 2)
        assert.match(usage.lines.error[0], /--public-key/)
    })
})

test('the native proxy listener passes the desktop feed and every installer of the page and nothing of the agent', async () => {
    const config = await readFile(NGINX_CONFIG, 'utf8')
    const block = /map "\$request_method:\$uri" \$desktop_update_download \{([^}]*)\}/.exec(config)[1]
    const allowed = [...block.matchAll(/^\s*~(\S+)\s+1;$/gm)].map(([, pattern]) => new RegExp(pattern))
    const passes = (method, file) => allowed.some((pattern) => pattern.test(`${method}:/downloads/${file}`))
    assert.ok(allowed.length > 0)
    assert.equal(passes('GET', FEED), true)
    for (const file of GROUP.files) assert.equal(passes('GET', file), true, file)
    assert.equal(passes('POST', FEED), false)
    assert.equal(passes('GET', 'nodestats-updates-v1.json'), false)
    assert.equal(passes('GET', 'nodestats-agent-0.3.0-linux-x64'), false)
})
