import { LuHouse } from 'react-icons/lu'

const normalizeUrl = (value: string) => value.replace(/\/$/, '')

export const privateDeployment = process.env.NEXT_PUBLIC_PRIVATE_DEPLOYMENT === 'true'

export const siteName = process.env.NEXT_PUBLIC_APP_NAME?.trim() || 'NodeStats'
const publicDomain = process.env.NEXT_PUBLIC_APP_DOMAIN?.trim()
export const siteUrl = normalizeUrl(
    publicDomain ? `https://${publicDomain}` : process.env.NEXT_PUBLIC_APP_URL?.trim() || 'http://localhost',
)
export const siteDescription =
    process.env.NEXT_PUBLIC_APP_DESCRIPTION?.trim() || 'Live hardware monitoring for your machines and workloads.'

export const githubRepoUrl = 'https://github.com/baranyaigabor/NodeStats'
export const githubReleasesUrl = 'https://github.com/baranyaigabor/NodeStats/releases/latest'

export const navbarItems = [{ icon: LuHouse, label: 'Home', href: '/' }]

export const footerItems = [{ icon: LuHouse, label: 'Home', href: '/' }]
