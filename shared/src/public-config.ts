import { z } from 'zod'

export const SocialProviderSchema = z.enum(['apple', 'github', 'google', 'microsoft', 'facebook'])

export const PublicConfigSchema = z.object({
    native: z.object({ enabled: z.boolean(), scheme: z.string().nullable() }).optional(),
    captcha: z
        .object({ enabled: z.boolean(), expoReturnUrls: z.array(z.string()), siteKey: z.string().min(1).optional() })
        .optional(),
    socialProviders: z.array(SocialProviderSchema),
    features: z.object({
        search: z.boolean(),
        uploads: z.boolean(),
        passwordReset: z.boolean(),
        payments: z.boolean(),
    }),
})

export type SocialProvider = z.infer<typeof SocialProviderSchema>
export type PublicConfig = z.infer<typeof PublicConfigSchema>
