/**
 * The files the downloads page offers. The module has no runtime imports, so the page, the unit tests and the
 * release check `infrastructure/verify-downloads.mjs` all derive the same list from the same code.
 * @module
 */
import type { DesktopPlatform, DownloadFile } from './DownloadsHub'

/** Checksum list of a release published on GitHub, one file for the agent and the desktop app together. */
const PUBLISHED_CHECKSUM_FILE = 'nodestats-SHA256SUMS.txt'

/** Name of the manifest the Kubernetes install card downloads. It has no version and no checksum. */
export const KUBERNETES_MANIFEST_FILE = 'nodestats-kubernetes.yaml'

/** Which release the page offers. The manual mode serves versioned files from `public/downloads`. */
export type ReleaseSource = {
    /** Version of the release published on GitHub. Absent for the manual release mode. */
    readonly publishedCliVersion?: string
    /** Agent release of the manual mode, `<version>-<revision>`. */
    readonly collectorRelease: string
    /** Desktop version of the manual mode. */
    readonly desktopRelease: string
}

/** A group of downloads together with the checksum list that covers them. */
export type ChecksummedFiles = {
    readonly files: readonly string[]
    readonly checksumFile: string
}

/** Everything the page and the release check need to know about the offered files. */
export type DownloadsManifest = {
    readonly collectorFiles: DownloadFile[]
    readonly collectorChecksumFile: string
    readonly desktopVersion: string | undefined
    readonly desktopPlatforms: DesktopPlatform[]
    readonly desktopChecksumFile: string
    readonly manualDesktopRelease: boolean
}

function publishedCollectorFiles(version: string): DownloadFile[] {
    return [
        { label: 'macOS Apple silicon · PKG', file: 'nodestats-cli-macos-arm64.pkg' },
        { label: 'macOS Intel · PKG', file: 'nodestats-cli-macos-x64.pkg' },
        { label: 'Windows x64 · Agent', file: `nodestats-agent-${version}-windows-x64.exe` },
        { label: 'Windows ARM64 · Agent', file: `nodestats-agent-${version}-windows-arm64.exe` },
        { label: 'Linux x64 · tar.gz', file: 'nodestats-cli-linux-x64.tar.gz' },
        { label: 'Linux ARM64 · tar.gz', file: 'nodestats-cli-linux-arm64.tar.gz' },
    ]
}

function manualCollectorFiles(release: string): DownloadFile[] {
    const files: [string, string][] = [
        ['macOS · PKG', 'macos.pkg'],
        ['Windows x64 · Installer', 'windows-x64.exe'],
        ['Windows ARM64 · Installer', 'windows-arm64.exe'],
        ['Linux x64 · tar.gz', 'linux-amd64.tar.gz'],
        ['Linux ARM64 · tar.gz', 'linux-arm64.tar.gz'],
    ]
    return files.map(([label, file]) => ({ label, file: `nodestats-${release}-${file}` }))
}

function publishedDesktopPlatforms(): DesktopPlatform[] {
    return [
        {
            name: 'macOS',
            id: 'macos',
            files: [
                { label: 'Apple silicon · DMG', file: 'nodestats-desktop-arm64.dmg' },
                { label: 'Intel · DMG', file: 'nodestats-desktop-x64.dmg' },
            ],
        },
        {
            name: 'Windows',
            id: 'windows',
            files: [
                { label: 'x64 · Installer', file: 'nodestats-desktop-x64.exe' },
                { label: 'ARM64 · Installer', file: 'nodestats-desktop-arm64.exe' },
            ],
        },
        {
            name: 'Linux',
            id: 'linux',
            files: [
                { label: 'x64 · AppImage', file: 'nodestats-desktop-x64.AppImage' },
                { label: 'ARM64 · AppImage', file: 'nodestats-desktop-arm64.AppImage' },
            ],
        },
    ]
}

function manualDesktopPlatforms(version: string): DesktopPlatform[] {
    const prefix = `nodestats-desktop-${version}-`
    return [
        {
            name: 'macOS',
            id: 'macos',
            files: [
                { label: 'Apple silicon · DMG', file: prefix + 'macos-arm64.dmg' },
                { label: 'Intel · DMG', file: prefix + 'macos-x64.dmg' },
            ],
        },
        {
            name: 'Windows',
            id: 'windows',
            files: [
                { label: 'x64 · Installer', file: prefix + 'windows-x64.exe' },
                { label: 'ARM64 · Installer', file: prefix + 'windows-arm64.exe' },
            ],
        },
        {
            name: 'Linux',
            id: 'linux',
            files: [
                { label: 'x64 · tar.gz', file: prefix + 'linux-x64.tar.gz' },
                { label: 'ARM64 · tar.gz', file: prefix + 'linux-arm64.tar.gz' },
            ],
        },
    ]
}

/**
 * Lists the files the downloads page offers for a release.
 * @param source The release the site was built for.
 * @returns The agent files, the desktop installers, their checksum lists and the version badge of the desktop app.
 */
export function downloadsManifest(source: ReleaseSource): DownloadsManifest {
    const { publishedCliVersion, collectorRelease, desktopRelease } = source
    const manualDesktopRelease = !publishedCliVersion
    const desktopVersion = manualDesktopRelease ? desktopRelease : undefined
    return {
        collectorFiles: publishedCliVersion
            ? publishedCollectorFiles(publishedCliVersion)
            : manualCollectorFiles(collectorRelease),
        collectorChecksumFile: publishedCliVersion
            ? PUBLISHED_CHECKSUM_FILE
            : `nodestats-${collectorRelease}-SHA256SUMS.txt`,
        desktopVersion,
        desktopPlatforms: manualDesktopRelease ? manualDesktopPlatforms(desktopRelease) : publishedDesktopPlatforms(),
        desktopChecksumFile: manualDesktopRelease
            ? `nodestats-desktop-${desktopRelease}-SHA256SUMS.txt`
            : PUBLISHED_CHECKSUM_FILE,
        manualDesktopRelease,
    }
}

/**
 * Groups the checksummed downloads of a manifest by the checksum list that covers them.
 * @param manifest Manifest of the page.
 * @returns The agent group and the desktop group.
 */
export function checksummedGroups(manifest: DownloadsManifest): { cli: ChecksummedFiles; desktop: ChecksummedFiles } {
    return {
        cli: { files: manifest.collectorFiles.map(({ file }) => file), checksumFile: manifest.collectorChecksumFile },
        desktop: {
            files: manifest.desktopPlatforms.flatMap(({ files }) => files.map(({ file }) => file)),
            checksumFile: manifest.desktopChecksumFile,
        },
    }
}
