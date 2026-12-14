import DownloadsHub, { type DesktopPlatform, type DownloadFile } from './DownloadsHub'
import { EnrollmentsProvider } from './EnrollmentsContext'
import { isDesktop } from '@/lib/native/platform'
import { githubReleasesUrl, githubRepoUrl, siteUrl } from '@/lib/constants'
import { collectorRelease, collectorVersion, publishedCliVersion } from '@/lib/collector-release'
import './downloads.css'

const releaseAvailable = process.env.NEXT_PUBLIC_NODESTATS_DOWNLOADS === 'true'
const collectorFiles: DownloadFile[] = (
    publishedCliVersion
        ? [
              ['macOS Apple silicon · PKG', 'nodestats-cli-macos-arm64.pkg'],
              ['macOS Intel · PKG', 'nodestats-cli-macos-x64.pkg'],
              ['Windows x64 · Agent', `nodestats-agent-${publishedCliVersion}-windows-x64.exe`],
              ['Windows ARM64 · Agent', `nodestats-agent-${publishedCliVersion}-windows-arm64.exe`],
              ['Linux x64 · tar.gz', 'nodestats-cli-linux-x64.tar.gz'],
              ['Linux ARM64 · tar.gz', 'nodestats-cli-linux-arm64.tar.gz'],
          ]
        : [
              ['macOS · PKG', 'macos.pkg'],
              ['Windows x64 · Installer', 'windows-x64.exe'],
              ['Windows ARM64 · Installer', 'windows-arm64.exe'],
              ['Linux x64 · tar.gz', 'linux-amd64.tar.gz'],
              ['Linux ARM64 · tar.gz', 'linux-arm64.tar.gz'],
          ].map(([label, file]) => [label, `nodestats-${collectorRelease}-${file}`])
).map(([label, file]) => ({ label, file }))

const manualDesktopRelease = !publishedCliVersion
const desktopVersion = manualDesktopRelease ? '0.2.8' : undefined
const desktopPrefix = `nodestats-desktop-${desktopVersion}-`
const desktopPlatforms: DesktopPlatform[] = [
    {
        name: 'macOS',
        id: 'macos',
        files: [
            {
                label: 'Apple silicon · DMG',
                file: manualDesktopRelease ? desktopPrefix + 'macos-arm64.dmg' : 'nodestats-desktop-arm64.dmg',
            },
            {
                label: 'Intel · DMG',
                file: manualDesktopRelease ? desktopPrefix + 'macos-x64.dmg' : 'nodestats-desktop-x64.dmg',
            },
        ],
    },
    {
        name: 'Windows',
        id: 'windows',
        files: [
            {
                label: 'x64 · Installer',
                file: manualDesktopRelease ? desktopPrefix + 'windows-x64.exe' : 'nodestats-desktop-x64.exe',
            },
            {
                label: 'ARM64 · Installer',
                file: manualDesktopRelease ? desktopPrefix + 'windows-arm64.exe' : 'nodestats-desktop-arm64.exe',
            },
        ],
    },
    {
        name: 'Linux',
        id: 'linux',
        files: manualDesktopRelease
            ? [
                  { label: 'x64 · tar.gz', file: desktopPrefix + 'linux-x64.tar.gz' },
                  { label: 'ARM64 · tar.gz', file: desktopPrefix + 'linux-arm64.tar.gz' },
              ]
            : [
                  { label: 'x64 · AppImage', file: 'nodestats-desktop-x64.AppImage' },
                  { label: 'ARM64 · AppImage', file: 'nodestats-desktop-arm64.AppImage' },
              ],
    },
]

export const metadata = { title: 'Downloads', alternates: { canonical: '/downloads' } }

export default function DownloadsPage() {
    const hub = (
        <DownloadsHub
            isDesktop={isDesktop}
            releaseAvailable={releaseAvailable}
            collectorVersion={collectorVersion}
            collectorFiles={collectorFiles}
            collectorChecksumFile={
                publishedCliVersion ? 'nodestats-SHA256SUMS.txt' : `nodestats-${collectorRelease}-SHA256SUMS.txt`
            }
            desktopVersion={desktopVersion}
            desktopChecksumFile={manualDesktopRelease ? desktopPrefix + 'SHA256SUMS.txt' : 'nodestats-SHA256SUMS.txt'}
            desktopPlatforms={desktopPlatforms}
            manualDesktopRelease={manualDesktopRelease}
            publishedCliVersion={publishedCliVersion}
            browserDownloadsUrl={new URL('/downloads', siteUrl).toString()}
            githubRepoUrl={githubRepoUrl}
            githubReleasesUrl={githubReleasesUrl}
        />
    )
    return isDesktop ? hub : <EnrollmentsProvider>{hub}</EnrollmentsProvider>
}
