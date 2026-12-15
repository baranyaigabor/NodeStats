import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { machOArchitectures } from './macho.mjs'
import {
    assertNativeBundle,
    expectedMachOArchitecture,
    foreignMachOFiles,
    listMachOFiles,
    parseAuditArguments,
} from './macos-package-audit.mjs'

const ARM64 = 0x0100000c
const X86_64 = 0x01000007

function thin(cpuType, padding = 24) {
    const header = Buffer.alloc(8 + padding)
    header.writeUInt32LE(0xfeedfacf, 0)
    header.writeUInt32LE(cpuType, 4)
    return header
}

function universal(...cpuTypes) {
    const header = Buffer.alloc(8 + cpuTypes.length * 20)
    header.writeUInt32BE(0xcafebabe, 0)
    header.writeUInt32BE(cpuTypes.length, 4)
    cpuTypes.forEach((cpuType, index) => header.writeUInt32BE(cpuType, 8 + index * 20))
    return header
}

function javaClass() {
    const header = Buffer.alloc(16)
    header.writeUInt32BE(0xcafebabe, 0)
    header.writeUInt32BE(61, 4)
    return header
}

function asar(files) {
    const bodies = Object.values(files)
    const tree = {}
    let offset = 0
    for (const [name, body] of Object.entries(files)) {
        tree[name] = { size: body.length, offset: String(offset) }
        offset += body.length
    }
    const json = Buffer.from(JSON.stringify({ files: tree }))
    const padded = Math.ceil(json.length / 4) * 4
    const prefix = Buffer.alloc(16 + padded)
    prefix.writeUInt32LE(4, 0)
    prefix.writeUInt32LE(8 + padded, 4)
    prefix.writeUInt32LE(4 + padded, 8)
    prefix.writeUInt32LE(json.length, 12)
    json.copy(prefix, 16)
    return Buffer.concat([prefix, ...bodies])
}

function bundle(t, files) {
    const root = mkdtempSync(join(tmpdir(), 'nodestats-audit-test-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, path, '..'), { recursive: true })
        writeFileSync(join(root, path), content)
    }
    return root
}

test('the header reader names thin, universal and unknown architectures without running anything', () => {
    assert.deepEqual(machOArchitectures(thin(ARM64)), ['arm64'])
    assert.deepEqual(machOArchitectures(thin(X86_64)), ['x86_64'])
    assert.deepEqual(machOArchitectures(universal(X86_64, ARM64)), ['arm64', 'x86_64'])
    assert.deepEqual(machOArchitectures(thin(0x00000007)), ['i386'])
    assert.deepEqual(machOArchitectures(thin(0x0300ab00)), ['cpu-0x300ab00'])
})

test('the header reader ignores scripts, short files and Java class files that share the universal magic', () => {
    assert.equal(machOArchitectures(Buffer.from('#!/bin/sh\necho ok\n')), null)
    assert.equal(machOArchitectures(Buffer.from('MZ')), null)
    assert.equal(machOArchitectures(javaClass()), null)
    assert.equal(machOArchitectures(universal(0x1234abcd)), null)
})

test('an arm64 bundle with arm64 code in the app and in its archive passes', (t) => {
    const root = bundle(t, {
        'Contents/MacOS/NodeStats': thin(ARM64),
        'Contents/Resources/collector/nodestats': thin(ARM64),
        'Contents/Resources/notes.txt': Buffer.from('plain text'),
        'Contents/Resources/app.asar': asar({ 'main.js': Buffer.from('main'), 'addon.node': thin(ARM64) }),
    })
    const files = assertNativeBundle(root, 'arm64')
    assert.deepEqual(
        files.map(({ path }) => path),
        [
            'Contents/MacOS/NodeStats',
            'Contents/Resources/app.asar!addon.node',
            'Contents/Resources/collector/nodestats',
        ],
    )
})

test('an Intel helper in an arm64 bundle fails the audit and is named', (t) => {
    const root = bundle(t, {
        'Contents/MacOS/NodeStats': thin(ARM64),
        'Contents/Resources/collector/nodestats': thin(X86_64),
        'Contents/Resources/collector/smartctl': thin(ARM64),
    })
    assert.throws(() => assertNativeBundle(root, 'arm64'), /collector\/nodestats \(x86_64\)/)
    const files = listMachOFiles(root)
    assert.deepEqual(
        foreignMachOFiles(files, 'arm64').map(({ path }) => path),
        ['Contents/Resources/collector/nodestats'],
    )
    assert.deepEqual(
        foreignMachOFiles(files, 'x64').map(({ path }) => path),
        ['Contents/MacOS/NodeStats', 'Contents/Resources/collector/smartctl'],
    )
})

test('a universal binary or a native module inside an archive is foreign code in a single architecture package', (t) => {
    const universalBundle = bundle(t, { 'Contents/MacOS/NodeStats': universal(ARM64, X86_64) })
    assert.throws(() => assertNativeBundle(universalBundle, 'arm64'), /NodeStats \(arm64, x86_64\)/)
    const archiveBundle = bundle(t, {
        'Contents/MacOS/NodeStats': thin(ARM64),
        'Contents/Resources/app.asar': asar({ 'addon.node': thin(X86_64) }),
    })
    assert.throws(() => assertNativeBundle(archiveBundle, 'arm64'), /app\.asar!addon\.node \(x86_64\)/)
})

test('symbolic links are not followed and an empty audit is an error', (t) => {
    const root = bundle(t, { 'Contents/MacOS/NodeStats': thin(ARM64) })
    symlinkSync('/usr/bin/true', join(root, 'Contents/MacOS/link'))
    assert.equal(listMachOFiles(root).length, 1)
    const empty = bundle(t, { 'Contents/Info.plist': Buffer.from('<plist/>') })
    assert.throws(() => assertNativeBundle(empty, 'arm64'), /no Mach-O file/)
})

test('the target architecture maps to the Mach-O name and the command line is validated', () => {
    assert.equal(expectedMachOArchitecture('arm64'), 'arm64')
    assert.equal(expectedMachOArchitecture('x64'), 'x86_64')
    assert.throws(() => expectedMachOArchitecture('ia32'), /Unknown package architecture/)
    assert.deepEqual(parseAuditArguments(['--arch', 'arm64', '/tmp/a.dmg']).paths, ['/tmp/a.dmg'])
    assert.equal(parseAuditArguments(['/tmp/a.app', '--arch', 'x64']).arch, 'x64')
    assert.throws(() => parseAuditArguments(['/tmp/a.dmg']), /Usage/)
    assert.throws(() => parseAuditArguments(['--arch', 'x86']), /Usage/)
})
