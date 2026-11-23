'use client'
import Link from 'next/link'
import { LuArrowUpRight, LuUserRound } from 'react-icons/lu'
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
            <nav aria-label='Account navigation'>
                {!isPending && (
                    <Link className='nav-account' href={session ? '/profile' : '/login'}>
                        {session ? <LuUserRound /> : null}
                        {session ? 'Profile' : 'Log in'}
                        <LuArrowUpRight />
                    </Link>
                )}
            </nav>
        </header>
    )
}
