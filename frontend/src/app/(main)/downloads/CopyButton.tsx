'use client'

import { useState } from 'react'
import { LuCheck, LuCopy } from 'react-icons/lu'

/** Copies a text to the clipboard and confirms it for a moment. */
export default function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
    const [copied, setCopied] = useState(false)
    return (
        <button
            type='button'
            className='dl-copy-btn'
            onClick={() => {
                void navigator.clipboard?.writeText(text).then(() => {
                    setCopied(true)
                    window.setTimeout(() => setCopied(false), 1600)
                })
            }}
        >
            {copied ? <LuCheck aria-hidden='true' /> : <LuCopy aria-hidden='true' />}
            <span>{copied ? 'Copied' : label}</span>
        </button>
    )
}
