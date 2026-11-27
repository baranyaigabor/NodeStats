import Link from 'next/link'
import { LuArrowLeft } from 'react-icons/lu'
import Navbar from '@/components/layout/Navbar'
import { Button } from '@/components/ui/button'
import { isDesktop } from '@/lib/native/platform'

export default function AuthLayout({ children }: { children: React.ReactNode }) {
    return (
        <>
            <Navbar logoOnly />
            <main className='account-stage'>
                {isDesktop && (
                    <div className='account-stage-nav'>
                        <Button asChild size='icon' variant='outline'>
                            <Link href='/' replace aria-label='Back to workspace' title='Back to workspace'>
                                <LuArrowLeft aria-hidden='true' />
                            </Link>
                        </Button>
                    </div>
                )}
                <div className='account-stage-body'>
                    <div className='account-form'>{children}</div>
                </div>
            </main>
        </>
    )
}
