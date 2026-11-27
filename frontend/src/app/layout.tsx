import '../../globals.css'
import { rootMetadata } from '@/lib/metadata'
import { Toaster } from 'sonner'
import DesktopRuntime from '@/components/desktop/DesktopRuntime'
import NativeLifecycle from '@/components/auth/NativeLifecycle'
import AmbientBackdrop from '@/components/layout/AmbientBackdrop'

export const metadata = rootMetadata

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return (
        <html lang='en' className='dark font-sans' suppressHydrationWarning>
            <body className='min-h-dvh bg-background text-foreground'>
                <AmbientBackdrop />
                <Toaster theme='dark' position='bottom-right' />
                <NativeLifecycle />
                <DesktopRuntime>{children}</DesktopRuntime>
            </body>
        </html>
    )
}
