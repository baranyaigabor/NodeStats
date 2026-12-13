import { Suspense } from 'react'
import LoginPageSkeleton from '@/components/skeletons/LoginPageSkeleton'
import LoginForm from '@/components/auth/LoginForm'
import { loginPageMetadata } from '@/lib/metadata'

export const metadata = loginPageMetadata

export default function LoginPage() {
    return (
        <Suspense fallback={<LoginPageSkeleton />}>
            <LoginForm />
        </Suspense>
    )
}
