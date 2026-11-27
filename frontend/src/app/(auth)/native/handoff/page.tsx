import { Suspense } from 'react'
import NativeHandoff from '@/components/auth/NativeHandoff'

export default function NativeHandoffPage() {
    return (
        <Suspense fallback={null}>
            <NativeHandoff />
        </Suspense>
    )
}
