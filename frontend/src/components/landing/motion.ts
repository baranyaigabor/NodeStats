'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'

const noMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** Adds `.is-in` to every `[data-reveal]` descendant once it scrolls into view. */
export function useReveal(root: RefObject<HTMLElement | null>) {
    useEffect(() => {
        const element = root.current
        if (!element) return
        const targets = element.querySelectorAll<HTMLElement>('[data-reveal]')
        if (!('IntersectionObserver' in window)) {
            targets.forEach((target) => target.classList.add('is-in'))
            return
        }
        const observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue
                    entry.target.classList.add('is-in')
                    observer.unobserve(entry.target)
                }
            },
            { rootMargin: '0px 0px -8% 0px', threshold: 0.12 },
        )
        targets.forEach((target) => observer.observe(target))
        return () => observer.disconnect()
    }, [root])
}

/** True once the element has been on screen; used to start one-shot animations. */
export function useInView<T extends HTMLElement>(threshold = 0.35) {
    const ref = useRef<T>(null)
    const [inView, setInView] = useState(false)
    useEffect(() => {
        const element = ref.current
        if (!element || inView) return
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (entry?.isIntersecting && entry.intersectionRatio >= threshold) setInView(true)
            },
            { rootMargin: '0px 0px -8% 0px', threshold },
        )
        observer.observe(element)
        return () => observer.disconnect()
    }, [inView, threshold])
    return [ref, inView] as const
}

/** Eases a number from 0 to `target` once `start` flips true. */
export function useCountUp(target: number, start: boolean, duration = 1400) {
    const [value, setValue] = useState(0)
    useEffect(() => {
        if (!start) return
        if (noMotion()) {
            setValue(target)
            return
        }
        let frame = 0
        const begin = performance.now()
        const step = (now: number) => {
            const progress = Math.min(1, (now - begin) / duration)
            setValue(target * (1 - Math.pow(1 - progress, 4)))
            if (progress < 1) frame = requestAnimationFrame(step)
        }
        frame = requestAnimationFrame(step)
        return () => cancelAnimationFrame(frame)
    }, [target, start, duration])
    return value
}

/** A shared heartbeat for the live mock readings. Pauses while the tab is hidden. */
export function useTicker(interval = 1000) {
    const [tick, setTick] = useState(0)
    useEffect(() => {
        let timer: ReturnType<typeof setInterval> | undefined
        const run = () => {
            clearInterval(timer)
            if (!document.hidden) timer = setInterval(() => setTick((value) => value + 1), interval)
        }
        run()
        document.addEventListener('visibilitychange', run)
        return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', run)
        }
    }, [interval])
    return tick
}

/** Writes the pointer position into `--mx`/`--my` (and a gentle tilt) for spotlight and parallax effects. */
export function usePointerVars<T extends HTMLElement>(tilt = 0) {
    const ref = useRef<T>(null)
    useEffect(() => {
        const element = ref.current
        if (!element || !window.matchMedia('(hover: hover) and (pointer: fine)').matches || noMotion()) return
        let frame = 0
        const move = (event: PointerEvent) => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                const box = element.getBoundingClientRect()
                const x = (event.clientX - box.left) / box.width
                const y = (event.clientY - box.top) / box.height
                element.style.setProperty('--mx', `${(x * 100).toFixed(2)}%`)
                element.style.setProperty('--my', `${(y * 100).toFixed(2)}%`)
                if (tilt) {
                    element.style.setProperty('--ry', `${((x - 0.5) * tilt).toFixed(2)}deg`)
                    element.style.setProperty('--rx', `${((0.5 - y) * tilt).toFixed(2)}deg`)
                }
            })
        }
        const leave = () => {
            cancelAnimationFrame(frame)
            element.style.setProperty('--rx', '0deg')
            element.style.setProperty('--ry', '0deg')
        }
        element.addEventListener('pointermove', move)
        element.addEventListener('pointerleave', leave)
        return () => {
            cancelAnimationFrame(frame)
            element.removeEventListener('pointermove', move)
            element.removeEventListener('pointerleave', leave)
        }
    }, [tilt])
    return ref
}

/** Deterministic pseudo-random sequence so server and client render the same first frame. */
export function seeded(seed: number) {
    let state = seed >>> 0
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0
        return state / 4294967296
    }
}
