'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'

const FALLBACK_WIDTH = 720

/**
 * Tracks the rendered width of an element so SVG charts can lay out in real pixels.
 * @returns A ref for the element and its current content width.
 */
export function useElementWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
    const ref = useRef<T | null>(null)
    const [width, setWidth] = useState(FALLBACK_WIDTH)

    useEffect(() => {
        const element = ref.current
        if (!element) return
        const observer = new ResizeObserver(([entry]) => {
            if (entry && entry.contentRect.width > 0) setWidth(Math.floor(entry.contentRect.width))
        })
        observer.observe(element)
        return () => observer.disconnect()
    }, [])

    return [ref, width]
}
