import type { ReactNode } from 'react'

export default function MainTemplate({ children }: { children: ReactNode }) {
    return <div className='motion-page'>{children}</div>
}
