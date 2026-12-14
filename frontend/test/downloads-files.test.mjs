import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const files = loadTsModule(new URL('../src/app/(main)/downloads/download-files.ts', import.meta.url))
const release = loadTsModule(new URL('../src/lib/collector-release.ts', import.meta.url))

const MANUAL = { collectorRelease: '0.3.0-0123456789ab', desktopRelease: '0.3.0' }
const PUBLISHED = { ...MANUAL, publishedCliVersion: '0.3.0' }
const namesOf = (list) => list.map(({ file }) => file)
const labelsOf = (list) => list.map(({ label }) => label)

test('the manual release names every agent file after the release and its revision', () => {
    const manifest = files.downloadsManifest(MANUAL)
    assert.deepEqual(namesOf(manifest.collectorFiles), [
        'nodestats-0.3.0-0123456789ab-macos.pkg',
        'nodestats-0.3.0-0123456789ab-windows-x64.exe',
        'nodestats-0.3.0-0123456789ab-windows-arm64.exe',
        'nodestats-0.3.0-0123456789ab-linux-amd64.tar.gz',
        'nodestats-0.3.0-0123456789ab-linux-arm64.tar.gz',
    ])
    assert.deepEqual(labelsOf(manifest.collectorFiles), [
        'macOS · PKG',
        'Windows x64 · Installer',
        'Windows ARM64 · Installer',
        'Linux x64 · tar.gz',
        'Linux ARM64 · tar.gz',
    ])
    assert.equal(manifest.collectorChecksumFile, 'nodestats-0.3.0-0123456789ab-SHA256SUMS.txt')
})

test('the manual release names every desktop installer after the desktop version', () => {
    const manifest = files.downloadsManifest(MANUAL)
    assert.equal(manifest.manualDesktopRelease, true)
    assert.equal(manifest.desktopVersion, '0.3.0')
    assert.deepEqual(
        manifest.desktopPlatforms.map(({ id, files: platformFiles }) => [id, namesOf(platformFiles)]),
        [
            ['macos', ['nodestats-desktop-0.3.0-macos-arm64.dmg', 'nodestats-desktop-0.3.0-macos-x64.dmg']],
            ['windows', ['nodestats-desktop-0.3.0-windows-x64.exe', 'nodestats-desktop-0.3.0-windows-arm64.exe']],
            ['linux', ['nodestats-desktop-0.3.0-linux-x64.tar.gz', 'nodestats-desktop-0.3.0-linux-arm64.tar.gz']],
        ],
    )
    assert.deepEqual(
        manifest.desktopPlatforms.map(({ name }) => name),
        ['macOS', 'Windows', 'Linux'],
    )
    assert.equal(manifest.desktopChecksumFile, 'nodestats-desktop-0.3.0-SHA256SUMS.txt')
})

test('a published release keeps its GitHub asset names and shows no desktop version badge', () => {
    const manifest = files.downloadsManifest(PUBLISHED)
    assert.deepEqual(namesOf(manifest.collectorFiles), [
        'nodestats-cli-macos-arm64.pkg',
        'nodestats-cli-macos-x64.pkg',
        'nodestats-agent-0.3.0-windows-x64.exe',
        'nodestats-agent-0.3.0-windows-arm64.exe',
        'nodestats-cli-linux-x64.tar.gz',
        'nodestats-cli-linux-arm64.tar.gz',
    ])
    assert.deepEqual(labelsOf(manifest.collectorFiles), [
        'macOS Apple silicon · PKG',
        'macOS Intel · PKG',
        'Windows x64 · Agent',
        'Windows ARM64 · Agent',
        'Linux x64 · tar.gz',
        'Linux ARM64 · tar.gz',
    ])
    assert.equal(manifest.manualDesktopRelease, false)
    assert.equal(manifest.desktopVersion, undefined)
    assert.deepEqual(
        manifest.desktopPlatforms.flatMap(({ files: platformFiles }) => namesOf(platformFiles)),
        [
            'nodestats-desktop-arm64.dmg',
            'nodestats-desktop-x64.dmg',
            'nodestats-desktop-x64.exe',
            'nodestats-desktop-arm64.exe',
            'nodestats-desktop-x64.AppImage',
            'nodestats-desktop-arm64.AppImage',
        ],
    )
    assert.equal(manifest.collectorChecksumFile, 'nodestats-SHA256SUMS.txt')
    assert.equal(manifest.desktopChecksumFile, 'nodestats-SHA256SUMS.txt')
})

test('the checksummed groups pair every offered file with the list that covers it', () => {
    const manual = files.checksummedGroups(files.downloadsManifest(MANUAL))
    assert.equal(manual.cli.files.length, 5)
    assert.equal(manual.cli.checksumFile, 'nodestats-0.3.0-0123456789ab-SHA256SUMS.txt')
    assert.equal(manual.desktop.files.length, 6)
    assert.equal(manual.desktop.checksumFile, 'nodestats-desktop-0.3.0-SHA256SUMS.txt')
    const published = files.checksummedGroups(files.downloadsManifest(PUBLISHED))
    assert.equal(published.cli.files.length, 6)
    assert.equal(published.desktop.checksumFile, published.cli.checksumFile)
})

test('the release constants name one agent revision and the desktop version of this release', () => {
    assert.match(release.collectorRelease, /^\d+\.\d+\.\d+-[0-9a-f]{12}$/)
    assert.match(release.desktopRelease, /^\d+\.\d+\.\d+$/)
    assert.equal(release.collectorVersion, release.collectorRelease.split('-')[0])
})
