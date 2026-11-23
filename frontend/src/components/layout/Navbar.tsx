'use client'
import Link from 'next/link'
import { LuArrowUpRight, LuDownload, LuUserRound } from 'react-icons/lu'
import { useSession } from '@/lib/use-session'

export default function Navbar() {
    const { data: session, isPending } = useSession()
    return (
        <header className='mast'>
            <Link className='wordmark' href='/' aria-label='NodeStats home'>
                <span className='mark' aria-hidden='true'>
                    <i />
                    <i />
                    <i />
                </span>
                NodeStats
            </Link>
            <nav aria-label='Main navigation' className='flex items-center gap-2'>
                <Link className='nav-account' href='/downloads'>
                    <LuDownload className='max-[420px]:hidden' aria-hidden='true' />
                    Downloads
                </Link>
                {!isPending && (
                    <Link className='nav-account' href={session ? '/profile' : '/login'}>
                        {session ? <LuUserRound className='max-[420px]:hidden' /> : null}
                        {session ? 'Profile' : 'Log in'}
                        <LuArrowUpRight className='max-[420px]:hidden' />
                    </Link>
                )}
            </nav>
        </header>
    )
}
