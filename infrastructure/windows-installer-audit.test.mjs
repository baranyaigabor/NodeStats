import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lzmaDecode } from './lzma.mjs'
import { findArchives, methodName, readArchive } from './sevenzip-archive.mjs'
import {
    ARM64_FILTER_ARCHIVE,
    BCJ2_ARCHIVE,
    HEALTHY_ARCHIVE,
    MISSING_EXECUTABLE_ARCHIVE,
    PLAIN_HEADER_ARCHIVE,
} from './sevenzip-archives.fixture.mjs'
import {
    MIN_UNPACKED_BYTES,
    assertInstallableInstaller,
    auditPayloads,
    parseAuditArguments,
    requiredPayloadFiles,
} from './windows-installer-audit.mjs'

const SAMPLE_REQUIRED = [
    'NodeStats.exe',
    'resources/app.asar',
    'resources/collector/nodestats.exe',
    'resources/collector/nodestats-overlay.exe',
]
const SAMPLE_OPTIONS = { executable: 'NodeStats.exe', requiredFiles: SAMPLE_REQUIRED, minimumBytes: 1000 }

function installerAround(archive) {
    return Buffer.concat([Buffer.from('MZ installer stub, not an archive: 7z'), archive, Buffer.from('trailing bytes')])
}

test('the archive reader lists files, empty entries and the coders of every file', () => {
    const entries = readArchive(HEALTHY_ARCHIVE, 0)
    assert.equal(entries.filter(({ directory }) => directory).length, 4)
    const exe = entries.find(({ path }) => path === 'NodeStats.exe')
    assert.equal(exe.size, 461)
    assert.deepEqual(exe.methods.map(methodName).sort(), ['BCJ', 'LZMA2'])
    const empty = entries.find(({ path }) => path === 'empty.txt')
    assert.deepEqual([empty.directory, empty.size, empty.methods], [false, 0, []])
})

test('compressed and plain headers describe the same archive', () => {
    assert.deepEqual(readArchive(PLAIN_HEADER_ARCHIVE, 0), readArchive(HEALTHY_ARCHIVE, 0))
    assert.notEqual(PLAIN_HEADER_ARCHIVE.length, HEALTHY_ARCHIVE.length)
})

test('the reader names the filters of the ARM64 and BCJ2 archives', () => {
    const methodsOf = (archive) => new Set(readArchive(archive, 0).flatMap(({ methods }) => methods.map(methodName)))
    assert.deepEqual([...methodsOf(ARM64_FILTER_ARCHIVE)].sort(), ['ARM64', 'LZMA2'])
    assert.deepEqual([...methodsOf(BCJ2_ARCHIVE)].sort(), ['BCJ2', 'LZMA', 'LZMA2'])
})

test('embedded archives are found by their checksummed header and everything else is ignored', () => {
    const installer = installerAround(HEALTHY_ARCHIVE)
    const offset = installer.indexOf(HEALTHY_ARCHIVE)
    assert.deepEqual(findArchives(installer), [offset])
    assert.deepEqual(findArchives(Buffer.from('no archive here')), [])
    const damaged = Buffer.from(installer)
    damaged[offset + 10] ^= 0xff
    assert.deepEqual(findArchives(damaged), [])
    assert.deepEqual(readArchive(installer, offset), readArchive(HEALTHY_ARCHIVE, 0))
    assert.throws(() => readArchive(installer, 0), /Not a valid 7z archive/)
})

test('a healthy payload has no problem', () => {
    const [audit] = auditPayloads(installerAround(HEALTHY_ARCHIVE), SAMPLE_OPTIONS)
    assert.deepEqual(audit.problems, [])
    assert.equal(audit.files, 7)
    assert.deepEqual(audit.methods, ['BCJ', 'LZMA2'])
})

test('the ARM64 filter that the NSIS extractor skips silently fails the audit', () => {
    const [audit] = auditPayloads(installerAround(ARM64_FILTER_ARCHIVE), SAMPLE_OPTIONS)
    assert.equal(audit.problems.length, 1)
    assert.match(audit.problems[0], /6 files use the ARM64 coder .* skips silently, for example/)
})

test('the BCJ2 filter that the 0.3.0 x64 installer proved to extract passes the audit', () => {
    const [audit] = auditPayloads(installerAround(BCJ2_ARCHIVE), SAMPLE_OPTIONS)
    assert.deepEqual(audit.problems, [])
})

test('a filter the extractor has never been shown to decode fails the audit', () => {
    const [audit] = auditPayloads(installerAround(ARM64_FILTER_ARCHIVE), {
        ...SAMPLE_OPTIONS,
        requiredFiles: ['NodeStats.exe'],
    })
    assert.equal(audit.problems.length, 1)
})

test('missing application files and a too small payload are reported with their names', () => {
    const [audit] = auditPayloads(installerAround(MISSING_EXECUTABLE_ARCHIVE), {
        ...SAMPLE_OPTIONS,
        minimumBytes: 1_000_000,
    })
    assert.deepEqual(audit.problems.slice(0, 3), [
        'NodeStats.exe is missing from the payload',
        'resources/collector/nodestats.exe is missing from the payload',
        'resources/collector/nodestats-overlay.exe is missing from the payload',
    ])
    assert.match(audit.problems[3], /unpacks to 0 MiB, below the minimum of 1 MiB/)
})

test('the default requirements name the application executable, the collector and the tools', () => {
    assert.deepEqual(requiredPayloadFiles('NodeStats Smoke.exe').slice(0, 3), [
        'NodeStats Smoke.exe',
        'resources/app.asar',
        'resources/collector/nodestats.exe',
    ])
    assert.equal(MIN_UNPACKED_BYTES, 250 * 1024 * 1024)
})

test('an installer file is audited from disk and an unhealthy one throws all its problems', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'nodestats-installer-audit-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const healthy = join(directory, 'healthy.exe')
    const broken = join(directory, 'broken.exe')
    const empty = join(directory, 'empty.exe')
    writeFileSync(healthy, installerAround(HEALTHY_ARCHIVE))
    writeFileSync(broken, installerAround(ARM64_FILTER_ARCHIVE))
    writeFileSync(empty, 'MZ')
    assert.equal(assertInstallableInstaller(healthy, SAMPLE_OPTIONS).length, 1)
    assert.throws(
        () => assertInstallableInstaller(broken, SAMPLE_OPTIONS),
        /would not install completely:\n {2}6 files/,
    )
    assert.throws(() => assertInstallableInstaller(empty, SAMPLE_OPTIONS), /holds no 7z application payload/)
})

test('the LZMA decoder rejects a stream that does not start with zero and one that ends early', () => {
    const properties = Buffer.from([0x5d, 0, 0, 1, 0])
    assert.throws(() => lzmaDecode(Buffer.from([1, 0, 0, 0, 0]), properties, 4), /zero byte/)
    assert.throws(() => lzmaDecode(Buffer.from([0, 0, 0, 0, 0]), properties, 4096), /ends unexpectedly|before/)
    assert.throws(() => lzmaDecode(Buffer.from([0, 0, 0, 0, 0]), Buffer.from([0x5d]), 4), /properties are too short/)
})

test('the command line needs the executable name and at least one installer', () => {
    assert.deepEqual(parseAuditArguments(['--executable', 'NodeStats.exe', '/tmp/a.exe']), {
        executable: 'NodeStats.exe',
        paths: ['/tmp/a.exe'],
    })
    assert.throws(() => parseAuditArguments(['/tmp/a.exe']), /Usage/)
    assert.throws(() => parseAuditArguments(['--executable', 'NodeStats.exe']), /Usage/)
})
