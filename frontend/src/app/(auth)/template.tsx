import type { ReactNode } from 'react'

export default function AuthTemplate({ children }: { children: ReactNode }) {
    return <div className='motion-page'>{children}</div>
}
