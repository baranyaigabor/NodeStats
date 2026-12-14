'use client'

import { useId } from 'react'
import { Select } from 'radix-ui'
import { LuCheck, LuChevronDown, LuChevronUp } from 'react-icons/lu'

type Option<T> = { value: T; label: string }

// Radix reserves the empty string for a placeholder. An empty folder ID is a real option.
const optionKey = (value: string | number) => `${typeof value}:${value}`

export function Combobox<T extends string | number>({
    label,
    value,
    options,
    onChange,
    disabled,
    hideLabel,
}: {
    label: string
    value: T
    options: readonly Option<T>[]
    onChange: (value: T) => void
    disabled?: boolean
    hideLabel?: boolean
}) {
    const id = useId()
    return (
        <div className='grid min-w-0 gap-2 text-sm'>
            <label htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
                {label}
            </label>
            <Select.Root
                disabled={disabled}
                value={optionKey(value)}
                onValueChange={(key) => {
                    const option = options.find(({ value }) => optionKey(value) === key)
                    if (option) onChange(option.value)
                }}
            >
                <Select.Trigger id={id} className='combobox-trigger'>
                    <span className='combobox-text'>
                        <Select.Value />
                    </span>
                    <Select.Icon asChild>
                        <LuChevronDown aria-hidden='true' />
                    </Select.Icon>
                </Select.Trigger>
                <Select.Portal>
                    <Select.Content
                        position='popper'
                        align='start'
                        sideOffset={6}
                        collisionPadding={8}
                        className='combobox-menu'
                    >
                        <Select.ScrollUpButton className='combobox-scroll'>
                            <LuChevronUp aria-hidden='true' />
                        </Select.ScrollUpButton>
                        <Select.Viewport className='p-1'>
                            {options.map(({ value, label }) => (
                                <Select.Item
                                    key={optionKey(value)}
                                    value={optionKey(value)}
                                    textValue={label}
                                    className='combobox-option'
                                >
                                    <span className='combobox-text' title={label}>
                                        <Select.ItemText>{label}</Select.ItemText>
                                    </span>
                                    <Select.ItemIndicator asChild>
                                        <LuCheck aria-hidden='true' />
                                    </Select.ItemIndicator>
                                </Select.Item>
                            ))}
                        </Select.Viewport>
                        <Select.ScrollDownButton className='combobox-scroll'>
                            <LuChevronDown aria-hidden='true' />
                        </Select.ScrollDownButton>
                    </Select.Content>
                </Select.Portal>
            </Select.Root>
        </div>
    )
}
