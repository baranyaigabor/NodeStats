import assert from 'node:assert/strict'
import test from 'node:test'
import {
    RELEASE_TARGETS,
    artifactFile,
    artifactTemplate,
    binaryPath,
    builderArguments,
    cargoArguments,
    checksumLine,
    executableName,
    parseEnvironmentFile,
    selectTargets,
} from './desktop-release-targets.mjs'
import { crossConfigure } from './smartmontools-targets.mjs'

const byName = (name) => RELEASE_TARGETS.find((target) => target.name === name)

test('the release covers the six installers of the Downloads page', () => {
    assert.deepEqual(
        RELEASE_TARGETS.map((target) => artifactFile('0.3.0', target)),
        [
            'nodestats-desktop-0.3.0-macos-arm64.dmg',
            'nodestats-desktop-0.3.0-macos-x64.dmg',
            'nodestats-desktop-0.3.0-windows-x64.exe',
            'nodestats-desktop-0.3.0-windows-arm64.exe',
            'nodestats-desktop-0.3.0-linux-x64.tar.gz',
            'nodestats-desktop-0.3.0-linux-arm64.tar.gz',
        ],
    )
})

test('target selection keeps the release order and rejects unknown names', () => {
    assert.deepEqual(
        selectTargets(['linux-arm64', 'macos-arm64']).map(({ name }) => name),
        ['macos-arm64', 'linux-arm64'],
    )
    assert.equal(selectTargets([]).length, 6)
    assert.throws(() => selectTargets(['freebsd-x64']), /Unknown desktop target freebsd-x64/)
})

test('electron-builder names every installer like the Downloads page expects', () => {
    assert.equal(artifactTemplate(byName('linux-x64')), 'nodestats-desktop-${version}-linux-${arch}.${ext}')
    assert.deepEqual(builderArguments(byName('macos-x64')), [
        '--mac',
        'dmg',
        '--x64',
        '-c.mac.artifactName=nodestats-desktop-${version}-macos-${arch}.${ext}',
    ])
    assert.deepEqual(builderArguments(byName('windows-arm64')).slice(0, 3), ['--win', 'nsis', '--arm64'])
    assert.deepEqual(builderArguments(byName('linux-arm64')).slice(0, 3), ['--linux', 'tar.gz', '--arm64'])
})

test('Linux binaries link against the glibc baseline while the output folder uses the plain triple', () => {
    const target = byName('linux-arm64')
    const args = cargoArguments(target, '/repo/client/Cargo.toml', '/cache/client')
    assert.deepEqual(args.slice(0, 5), [
        'zigbuild',
        '--release',
        '--locked',
        '--target',
        'aarch64-unknown-linux-gnu.2.28',
    ])
    assert.equal(
        binaryPath(target, '/cache/client', 'nodestats'),
        '/cache/client/aarch64-unknown-linux-gnu/release/nodestats',
    )
    assert.deepEqual(cargoArguments(byName('windows-x64'), 'Cargo.toml', '/cache').slice(0, 5), [
        'build',
        '--release',
        '--locked',
        '--target',
        'x86_64-pc-windows-gnu',
    ])
})

test('Windows binaries carry the exe suffix and PresentMon ships on both Windows targets', () => {
    assert.equal(executableName(byName('windows-arm64'), 'nodestats'), 'nodestats.exe')
    assert.equal(executableName(byName('macos-x64'), 'nodestats'), 'nodestats')
    assert.deepEqual(
        RELEASE_TARGETS.filter((target) => target.presentMon).map(({ name }) => name),
        ['windows-x64', 'windows-arm64'],
    )
})

test('smartctl is cross compiled with the compiler of the target', () => {
    const darwin = crossConfigure(byName('macos-x64').smartctl, {})
    assert.equal(darwin.env.CC, 'clang -arch x86_64')
    assert.ok(darwin.options.includes('--host=x86_64-apple-darwin'))
    const linux = crossConfigure(byName('linux-arm64').smartctl, { ZIG: '/opt/zig' })
    assert.equal(linux.env.CC, '/opt/zig cc -target aarch64-linux-gnu.2.28')
    assert.equal(linux.env.LDFLAGS, '-s')
    assert.equal(crossConfigure(byName('windows-x64').smartctl, {}), undefined)
    assert.equal(crossConfigure(byName('macos-arm64').smartctl, {}), undefined)
})

test('the build environment file keeps values with spaces and rejects malformed lines', () => {
    assert.deepEqual(parseEnvironmentFile('APP_ID=nodestats\n\nELECTRON_MAINTAINER=NodeStats <team@example.test>\n'), {
        APP_ID: 'nodestats',
        ELECTRON_MAINTAINER: 'NodeStats <team@example.test>',
    })
    assert.throws(() => parseEnvironmentFile('no equals sign'), /Invalid line/)
    assert.throws(() => parseEnvironmentFile('1BAD=value'), /Invalid line/)
})

test('checksum lines use the format of sha256sum --check', () => {
    assert.equal(
        checksumLine('ab'.repeat(32), '/stage/nodestats-desktop-0.3.0-macos-arm64.dmg'),
        `${'ab'.repeat(32)}  nodestats-desktop-0.3.0-macos-arm64.dmg`,
    )
})
