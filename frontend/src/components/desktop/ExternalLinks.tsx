'use client'

import { useState } from 'react'
import { LuArrowUpRight, LuGithub, LuGlobe, LuStar } from 'react-icons/lu'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { githubRepoUrl, siteUrl } from '@/lib/constants'
import { openWebDashboard } from '@/lib/native/auth'
import { isDesktop } from '@/lib/native/platform'

function WebAppButton({ signedIn }: { signedIn: boolean }) {
    const [opening, setOpening] = useState(false)
    if (!isDesktop) return null

    const webHost = new URL(process.env.NEXT_PUBLIC_APP_URL || siteUrl).host

    return (
        <Button
            type='button'
            variant='outline'
            className='w-fit'
            disabled={opening}
            onClick={() => {
                setOpening(true)
                void openWebDashboard(signedIn)
                    .catch((error) => {
                        toast.error(error instanceof Error ? error.message : 'Could not open the web app.')
                    })
                    .finally(() => setOpening(false))
            }}
        >
            <LuGlobe aria-hidden='true' />
            {opening ? 'Opening…' : `Open ${webHost}`}
            <LuArrowUpRight aria-hidden='true' />
        </Button>
    )
}

function WebAppDescription({ signedIn }: { signedIn: boolean }) {
    const webHost = new URL(process.env.NEXT_PUBLIC_APP_URL || siteUrl).host
    return (
        <p className='text-sm text-muted-foreground'>
            {signedIn
                ? `Open ${webHost} in your browser. You’ll be signed in automatically.`
                : `Open ${webHost} in your browser.`}
        </p>
    )
}

export function WebAppSection({ signedIn }: { signedIn: boolean }) {
    if (!isDesktop) return null

    return (
        <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
            <legend className='px-2 font-semibold'>Web app</legend>
            <WebAppDescription signedIn={signedIn} />
            <WebAppButton signedIn={signedIn} />
        </fieldset>
    )
}

export function ExternalLinksSection({ signedIn }: { signedIn: boolean }) {
    return (
        <fieldset className='grid gap-3 rounded-xl border border-border p-5'>
            <legend className='px-2 font-semibold'>{isDesktop ? 'Links' : 'Open source'}</legend>
            {isDesktop && <WebAppDescription signedIn={signedIn} />}
            <p className='text-sm text-muted-foreground'>
                NodeStats is open source on GitHub. Browse the repository, report issues, or leave a star to support the
                project.
            </p>
            <div className='flex flex-wrap gap-2'>
                <WebAppButton signedIn={signedIn} />
                <Button asChild variant='outline' className='w-fit'>
                    <a href={githubRepoUrl} target='_blank' rel='noopener noreferrer'>
                        <LuGithub aria-hidden='true' />
                        View on GitHub
                        <LuArrowUpRight aria-hidden='true' />
                    </a>
                </Button>
                <Button asChild variant='outline' className='w-fit'>
                    <a href={githubRepoUrl} target='_blank' rel='noopener noreferrer'>
                        <LuStar aria-hidden='true' className='text-primary' />
                        Star on GitHub
                    </a>
                </Button>
            </div>
        </fieldset>
    )
}
