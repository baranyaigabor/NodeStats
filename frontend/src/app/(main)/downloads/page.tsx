import DownloadsHub from './DownloadsHub'
import { EnrollmentsProvider } from './EnrollmentsContext'
import { downloadsManifest } from './download-files'
import { isDesktop } from '@/lib/native/platform'
import { githubReleasesUrl, githubRepoUrl, siteUrl } from '@/lib/constants'
import { collectorRelease, collectorVersion, desktopRelease, publishedCliVersion } from '@/lib/collector-release'
import './downloads.css'

const releaseAvailable = process.env.NEXT_PUBLIC_NODESTATS_DOWNLOADS === 'true'
const manifest = downloadsManifest({ publishedCliVersion, collectorRelease, desktopRelease })

export const metadata = { title: 'Downloads', alternates: { canonical: '/downloads' } }

export default function DownloadsPage() {
    const hub = (
        <DownloadsHub
            isDesktop={isDesktop}
            releaseAvailable={releaseAvailable}
            collectorVersion={collectorVersion}
            collectorFiles={manifest.collectorFiles}
            collectorChecksumFile={manifest.collectorChecksumFile}
            desktopVersion={manifest.desktopVersion}
            desktopChecksumFile={manifest.desktopChecksumFile}
            desktopPlatforms={manifest.desktopPlatforms}
            manualDesktopRelease={manifest.manualDesktopRelease}
            publishedCliVersion={publishedCliVersion}
            browserDownloadsUrl={new URL('/downloads', siteUrl).toString()}
            githubRepoUrl={githubRepoUrl}
            githubReleasesUrl={githubReleasesUrl}
        />
    )
    return isDesktop ? hub : <EnrollmentsProvider>{hub}</EnrollmentsProvider>
}
