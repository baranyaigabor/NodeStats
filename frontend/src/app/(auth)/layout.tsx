import Image from 'next/image'
import Navbar from '@/components/layout/Navbar'
export default function AuthLayout({ children }: { children: React.ReactNode }) {
    return (
        <>
            <Navbar />
            <main className='account-stage'>
                <div className='account-spread'>
                    <div className='account-form'>{children}</div>
                    <div className='hardware-plate' aria-hidden='true'>
                        <div className='plate-type'>
                            Hardware
                            <br />
                            telemetry.
                        </div>
                        <Image priority src='/processor.webp' width={960} height={800} alt='' />
                    </div>
                </div>
            </main>
        </>
    )
}
