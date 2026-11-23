import Navbar from '@/components/layout/Navbar'
export default function AuthLayout({ children }: { children: React.ReactNode }) {
    return (
        <>
            <Navbar />
            <main className='account-stage'>
                <div className='account-form'>{children}</div>
            </main>
        </>
    )
}
