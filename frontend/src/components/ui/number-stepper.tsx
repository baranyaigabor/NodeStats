'use client'

import { useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { LuChevronDown, LuChevronUp } from 'react-icons/lu'

export function clampStepValue(value: number, min: number, max: number) {
    return Math.max(min, Math.min(max, Math.round(value)))
}

function parseDraft(raw: string): number | null {
    const cleaned = raw.trim().replace(/%$/, '')
    if (!/^\d+$/.test(cleaned)) return null
    return Number.parseInt(cleaned, 10)
}

export function NumberStepper({
    label,
    value,
    min,
    max,
    step = 1,
    suffix,
    disabled,
    onChange,
}: {
    label: string
    value: number
    min: number
    max: number
    step?: number
    suffix?: string
    disabled?: boolean
    onChange: (value: number) => void
}) {
    const id = useId()
    const inputRef = useRef<HTMLInputElement>(null)
    const [draft, setDraft] = useState<string | null>(null)
    const displayValue = draft ?? String(value)
    const currentNumeric = draft !== null ? (parseDraft(draft) ?? value) : value
    const maxDigits = Math.max(String(max).length, 1)

    function commitDraft() {
        if (draft === null) return
        const parsed = parseDraft(draft)
        setDraft(null)
        if (parsed === null) return
        const next = clampStepValue(parsed, min, max)
        if (next !== value) onChange(next)
    }

    function applyStep(delta: number) {
        if (disabled) return
        const next = clampStepValue(currentNumeric + delta, min, max)
        setDraft(null)
        if (next !== value) onChange(next)
    }

    function onInputChange(event: ChangeEvent<HTMLInputElement>) {
        const next = event.target.value.replace(/[^\d]/g, '').slice(0, maxDigits)
        setDraft(next)
        const parsed = parseDraft(next)
        if (parsed !== null && parsed >= min && parsed <= max && parsed !== value) {
            onChange(parsed)
        }
    }

    function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
        switch (event.key) {
            case 'ArrowUp':
                event.preventDefault()
                applyStep(step)
                break
            case 'ArrowDown':
                event.preventDefault()
                applyStep(-step)
                break
            case 'Home':
                event.preventDefault()
                setDraft(null)
                if (value !== min) onChange(min)
                break
            case 'End':
                event.preventDefault()
                setDraft(null)
                if (value !== max) onChange(max)
                break
            case 'Enter':
                event.preventDefault()
                commitDraft()
                break
            case 'Escape':
                event.preventDefault()
                setDraft(null)
                break
        }
    }

    return (
        <div className='grid min-w-0 gap-2 text-sm'>
            <label htmlFor={id}>{label}</label>
            <div className='number-stepper' data-disabled={disabled ? '' : undefined}>
                <div
                    className='number-stepper-field'
                    onMouseDown={(event) => {
                        if (disabled || event.target === inputRef.current) return
                        event.preventDefault()
                        inputRef.current?.focus()
                    }}
                >
                    <input
                        ref={inputRef}
                        id={id}
                        type='text'
                        inputMode='numeric'
                        role='spinbutton'
                        aria-valuemin={min}
                        aria-valuemax={max}
                        aria-valuenow={value}
                        aria-valuetext={suffix ? `${value}${suffix}` : String(value)}
                        disabled={disabled}
                        value={displayValue}
                        style={{ width: `calc(${Math.max(1, displayValue.length)}ch + 2px)` }}
                        className='number-stepper-input'
                        onChange={onInputChange}
                        onBlur={commitDraft}
                        onKeyDown={onKeyDown}
                    />
                    {suffix && (
                        <span className='number-stepper-suffix' aria-hidden='true'>
                            {suffix}
                        </span>
                    )}
                </div>
                <div className='number-stepper-arrows'>
                    <button
                        type='button'
                        className='number-stepper-btn'
                        aria-label={`Increase ${label}`}
                        disabled={disabled || currentNumeric >= max}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => applyStep(step)}
                    >
                        <LuChevronUp aria-hidden='true' />
                    </button>
                    <button
                        type='button'
                        className='number-stepper-btn'
                        aria-label={`Decrease ${label}`}
                        disabled={disabled || currentNumeric <= min}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => applyStep(-step)}
                    >
                        <LuChevronDown aria-hidden='true' />
                    </button>
                </div>
            </div>
        </div>
    )
}
