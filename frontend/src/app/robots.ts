import type { MetadataRoute } from 'next'

import { privateDeployment, siteUrl } from '@/lib/constants'

export const dynamic = 'force-static'

export default function robots(): MetadataRoute.Robots {
    if (privateDeployment) return { rules: { userAgent: '*', disallow: '/' } }

    return {
        rules: {
            userAgent: '*',
            allow: '/',
            disallow: ['/user', '/user/'],
        },
        sitemap: `${siteUrl}/sitemap.xml`,
        host: siteUrl,
    }
}
