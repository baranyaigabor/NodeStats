'use client'

import { useEffect, useState, type RefObject } from 'react'
import type { ViewSize } from './viewport'

/**
 * Follows the size of an element in pixels, so a drawing can use real pixels as its units and the graph can start in
 * a view that fits the space it really has. Before the element is measured, and where `ResizeObserver` is missing,
 * the fallback is used.
 * @param ref Element to measure.
 * @param fallback Size until the first measurement.
 */
export function useElementSize(ref: RefObject<Element | null>, fallback: ViewSize): ViewSize {
    const [size, setSize] = useState(fallback)
    useEffect(() => {
        const element = ref.current
        if (!element || typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(([entry]) => {
            if (!entry) return
            const width = Math.round(entry.contentRect.width)
            const height = Math.round(entry.contentRect.height)
            if (width <= 0 || height <= 0) return
            setSize((current) => (current.width === width && current.height === height ? current : { width, height }))
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [ref])
    return size
}
