import type { MetadataRoute } from 'next'

import { privateDeployment, siteUrl } from '@/lib/constants'

export const dynamic = 'force-static'

export default function sitemap(): MetadataRoute.Sitemap {
    if (privateDeployment) return []

    const lastModified = new Date()

    return [
        {
            url: siteUrl,
            lastModified,
            changeFrequency: 'weekly',
            priority: 1,
        },
    ]
}
