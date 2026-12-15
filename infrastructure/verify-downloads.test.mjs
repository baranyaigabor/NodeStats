import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checksummedGroups, downloadsManifest } from '../frontend/src/app/(main)/downloads/download-files.ts'
import { main, parseChecksums, verifyDownloads } from './verify-downloads.mjs'

const SOURCE = { collectorRelease: '0.3.0-0123456789ab', desktopRelease: '0.3.1' }
const GROUPS = checksummedGroups(downloadsManifest(SOURCE))
const KUBERNETES = 'nodestats-kubernetes.yaml'
const sha256 = (content) => createHash('sha256').update(content).digest('hex')
const contentOf = (file) => `content of ${file}`

async function withDirectory(body) {
    const directory = await mkdtemp(join(tmpdir(), 'verify-downloads-'))
    try {
        return await body(directory)
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}

async function stageGroup(directory, group, { prefix = './', skip = [], tamper = [], omitFromList = [] } = {}) {
    const lines = []
    for (const file of group.files) {
        if (!skip.includes(file))
            await writeFile(join(directory, file), tamper.includes(file) ? 'tampered' : contentOf(file))
        if (!omitFromList.includes(file)) lines.push(`${sha256(contentOf(file))}  ${prefix}${file}`)
    }
    await writeFile(join(directory, group.checksumFile), lines.join('\n') + '\n')
}

async function stageRelease(directory, options = {}) {
    await stageGroup(directory, GROUPS.cli, options.cli)
    await stageGroup(directory, GROUPS.desktop, options.desktop)
    await writeFile(join(directory, KUBERNETES), 'apiVersion: v1\n')
}

const run = (directory, scope = 'all') => verifyDownloads({ directory, scope, source: SOURCE })

function capture() {
    const lines = { log: [], error: [] }
    return { lines, output: { log: (line) => lines.log.push(line), error: (line) => lines.error.push(line) } }
}

test('a complete release with matching checksums verifies without problems', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        const { checked, problems } = await run(directory)
        assert.deepEqual(problems, [])
        assert.equal(checked.length, GROUPS.cli.files.length + GROUPS.desktop.files.length + 1)
        assert.equal(
            checked.find(({ file }) => file === GROUPS.cli.files[0]).sha256,
            sha256(contentOf(GROUPS.cli.files[0])),
        )
    })
})

test('a file that the page links but the directory lacks is named in the problem', async () => {
    await withDirectory(async (directory) => {
        const missing = GROUPS.cli.files[1]
        await stageRelease(directory, { cli: { skip: [missing] } })
        const { problems } = await run(directory)
        assert.equal(problems.length, 1)
        assert.match(problems[0], new RegExp(`cli: ${missing} is missing in `))
    })
})

test('a file that differs from its checksum reports both hashes', async () => {
    await withDirectory(async (directory) => {
        const tampered = GROUPS.desktop.files[0]
        await stageRelease(directory, { desktop: { tamper: [tampered] } })
        const { problems } = await run(directory)
        assert.equal(problems.length, 1)
        assert.ok(problems[0].includes(`checksum mismatch for ${tampered}`))
        assert.ok(problems[0].includes(`the file is ${sha256('tampered')}`))
        assert.ok(problems[0].includes(`lists ${sha256(contentOf(tampered))}`))
    })
})

test('a file that its checksum list does not name is a problem', async () => {
    await withDirectory(async (directory) => {
        const unlisted = GROUPS.cli.files[2]
        await stageRelease(directory, { cli: { omitFromList: [unlisted] } })
        const { problems } = await run(directory)
        assert.deepEqual(problems, [`cli: ${unlisted} is not listed in ${GROUPS.cli.checksumFile}`])
    })
})

test('the installers of an earlier desktop release left in the directory are a problem, the feed is not', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        await writeFile(join(directory, 'nodestats-desktop-updates-v1.json'), '{}')
        await writeFile(join(directory, 'nodestats-desktop-0.3.0-macos-arm64.dmg'), 'earlier release')
        await writeFile(join(directory, 'nodestats-desktop-0.3.0-SHA256SUMS.txt'), 'earlier release')
        const desktop = await run(directory, 'desktop')
        assert.deepEqual(desktop.problems, [
            `desktop: nodestats-desktop-0.3.0-SHA256SUMS.txt is not offered by the page and must be removed from ${directory}`,
            `desktop: nodestats-desktop-0.3.0-macos-arm64.dmg is not offered by the page and must be removed from ${directory}`,
        ])
        assert.deepEqual((await run(directory, 'cli')).problems, [])
    })
})

test('a missing checksum list is one problem next to the files that are missing', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        await rm(join(directory, GROUPS.desktop.checksumFile))
        await rm(join(directory, GROUPS.desktop.files[0]))
        const { problems } = await run(directory)
        assert.equal(problems.length, 2)
        assert.match(problems[0], /desktop: checksum list .*SHA256SUMS\.txt is missing/)
        assert.match(problems[1], new RegExp(`desktop: ${GROUPS.desktop.files[0]} is missing`))
    })
})

test('an empty file and a missing Kubernetes manifest are problems', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        await writeFile(join(directory, GROUPS.cli.files[0]), '')
        await rm(join(directory, KUBERNETES))
        const { problems } = await run(directory, 'cli')
        assert.deepEqual(problems, [
            `cli: ${GROUPS.cli.files[0]} is empty`,
            `cli: ${KUBERNETES} is missing in ${directory}`,
        ])
    })
})

test('the scope limits the check to the agent files or the desktop installers', async () => {
    await withDirectory(async (directory) => {
        await stageGroup(directory, GROUPS.cli)
        await writeFile(join(directory, KUBERNETES), 'apiVersion: v1\n')
        assert.deepEqual((await run(directory, 'cli')).problems, [])
        assert.equal((await run(directory, 'desktop')).problems.length, GROUPS.desktop.files.length + 1)
        assert.equal((await run(directory, 'all')).problems.length, GROUPS.desktop.files.length + 1)
    })
})

test('checksum lists with binary markers, dot slash prefixes and blank lines are read', () => {
    const hash = 'a'.repeat(64)
    const { entries, problems } = parseChecksums(
        `${hash}  ./one.bin\n\n${hash} *two.bin\n${hash.toUpperCase()}  three.bin\n`,
    )
    assert.deepEqual(problems, [])
    assert.deepEqual(
        [...entries],
        [
            ['one.bin', hash],
            ['two.bin', hash],
            ['three.bin', hash],
        ],
    )
})

test('a malformed line and a file listed twice with different hashes are reported', () => {
    const { problems } = parseChecksums(`not a checksum\n${'a'.repeat(64)}  one.bin\n${'b'.repeat(64)}  one.bin\n`)
    assert.deepEqual(problems, [
        'line 1 is not a SHA-256 checksum entry: not a checksum',
        'one.bin is listed twice with different hashes',
    ])
})

test('a checksum list with a malformed line fails the release it covers', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        await writeFile(join(directory, GROUPS.cli.checksumFile), 'garbage\n')
        const { problems } = await run(directory, 'cli')
        assert.match(problems[0], /cli: .*SHA256SUMS\.txt line 1 is not a SHA-256 checksum entry: garbage/)
        assert.ok(problems.some((problem) => problem.includes('is not listed in')))
    })
})

test('the published release names its files and uses one checksum list for both products', async () => {
    await withDirectory(async (directory) => {
        const published = { ...SOURCE, publishedCliVersion: '0.3.0' }
        const groups = checksummedGroups(downloadsManifest(published))
        const files = [...groups.cli.files, ...groups.desktop.files]
        const lines = []
        for (const file of files) {
            await writeFile(join(directory, file), contentOf(file))
            lines.push(`${sha256(contentOf(file))}  ${file}`)
        }
        await writeFile(join(directory, groups.cli.checksumFile), lines.join('\n') + '\n')
        await writeFile(join(directory, KUBERNETES), 'apiVersion: v1\n')
        const { checked, problems } = await verifyDownloads({ directory, scope: 'all', source: published })
        assert.deepEqual(problems, [])
        assert.equal(checked.length, files.length + 1)
    })
})

test('the command line exits 0 for a good release, 1 for a bad one and 2 for bad usage', async () => {
    await withDirectory(async (directory) => {
        await stageRelease(directory)
        const release = [
            '--release',
            SOURCE.collectorRelease,
            '--desktop-release',
            SOURCE.desktopRelease,
            '--dir',
            directory,
        ]
        const good = capture()
        assert.equal(await main(release, good.output), 0)
        assert.match(good.lines.log.at(-1), /^All \d+ downloads of scope all exist and match/)
        await rm(join(directory, GROUPS.cli.files[0]))
        const bad = capture()
        assert.equal(await main(release, bad.output), 1)
        assert.match(bad.lines.error[0], /^FAIL {2}cli: .* is missing in /)
        assert.match(bad.lines.error.at(-1), /^1 problem\(s\), \d+ file\(s\) verified in /)
        for (const argument of [
            ['--scope', 'everything'],
            ['--release', '0.3.0'],
            ['--desktop-release', 'x'],
            ['--published-version', 'v1'],
        ]) {
            const usage = capture()
            assert.equal(await main(argument, usage.output), 2)
            assert.match(usage.lines.error[0], /^--/)
        }
    })
})
