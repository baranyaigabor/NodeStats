import { Skeleton } from '@/components/ui/skeleton'

export default function ProfilePageSkeleton() {
    return (
        <div className='mx-auto grid max-w-2xl gap-7 px-5 py-8'>
            <div className='flex items-center justify-between gap-3'>
                <div className='flex items-center gap-3'>
                    <Skeleton className='size-8 rounded-lg' />
                    <Skeleton className='h-8 w-24' />
                </div>
                <Skeleton className='h-8 w-24 rounded-lg' />
            </div>
            <div className='grid gap-4 rounded-xl border border-border p-5'>
                <Skeleton className='h-5 w-20' />
                <div className='flex flex-col gap-2 sm:flex-row sm:items-center'>
                    <Skeleton className='h-10 max-w-sm flex-1 rounded-[7px]' />
                    <Skeleton className='h-10 w-28 rounded-lg' />
                </div>
                <div className='grid gap-1 border-t border-border pt-4'>
                    <Skeleton className='h-4 w-28' />
                    <Skeleton className='h-4 w-52' />
                </div>
            </div>
            <div className='grid gap-3 rounded-xl border border-border p-5'>
                <Skeleton className='h-5 w-20' />
                <Skeleton className='h-4 w-64' />
                <Skeleton className='h-8 w-36 rounded-lg' />
            </div>
        </div>
    )
}
