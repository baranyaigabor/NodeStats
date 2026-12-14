'use client'

import { useEffect, useState, type RefObject } from 'react'

/**
 * Follows the width of an element, so a chart can lay itself out in real pixels and keep its text readable at
 * every size. Before the element is measured, and where `ResizeObserver` is missing, the fallback is used.
 * @param ref Element to measure.
 * @param fallback Width in pixels until the first measurement.
 */
export function useElementWidth(ref: RefObject<HTMLElement | null>, fallback: number): number {
    const [width, setWidth] = useState(fallback)
    useEffect(() => {
        const element = ref.current
        if (!element || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(([entry]) => {
            if (entry && entry.contentRect.width > 0) setWidth(Math.round(entry.contentRect.width))
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [ref])
    return width
}
