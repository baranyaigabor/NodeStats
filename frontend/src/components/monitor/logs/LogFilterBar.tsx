'use client'

import { useId } from 'react'
import { LuCaseSensitive, LuRegex, LuSearch } from 'react-icons/lu'
import { Input } from '@/components/ui/input'
import type { LogFilterSpec } from './log-filter'
import { LOG_FILTER_MAX_CHARS } from './log-limits'

/**
 * Filter row of the log view: the text or pattern, the pattern and case toggles and the source picker.
 * A pattern the safe engine refuses is explained under the field, and the previous filter stays in effect.
 * @param props.filter What the user typed.
 * @param props.error Why the typed filter is not applied, if it is refused.
 * @param props.sources Sources seen so far. The picker shows when there is more than one.
 * @param props.onChange Called with the new filter after every edit.
 */
export default function LogFilterBar({
    filter,
    error,
    sources,
    onChange,
}: {
    filter: LogFilterSpec
    error?: string
    sources: readonly string[]
    onChange: (filter: LogFilterSpec) => void
}) {
    const errorId = useId()
    return (
        <div className='log-filter'>
            <div className='log-filter-row'>
                <label className='log-filter-field'>
                    <LuSearch aria-hidden='true' />
                    <span className='sr-only'>Filter log lines</span>
                    <Input
                        type='search'
                        value={filter.query}
                        maxLength={LOG_FILTER_MAX_CHARS}
                        placeholder={filter.mode === 'regex' ? 'Pattern, for example status=5\\d\\d' : 'Filter lines'}
                        aria-invalid={error !== undefined}
                        aria-describedby={error === undefined ? undefined : errorId}
                        onChange={(event) => onChange({ ...filter, query: event.target.value })}
                    />
                </label>
                <button
                    type='button'
                    className='outline-btn'
                    aria-pressed={filter.mode === 'regex'}
                    title='Read the filter as a pattern'
                    onClick={() => onChange({ ...filter, mode: filter.mode === 'regex' ? 'text' : 'regex' })}
                >
                    <LuRegex aria-hidden='true' />
                    Pattern
                </button>
                <button
                    type='button'
                    className='outline-btn'
                    aria-pressed={filter.caseSensitive}
                    title='Match upper and lower case exactly'
                    onClick={() => onChange({ ...filter, caseSensitive: !filter.caseSensitive })}
                >
                    <LuCaseSensitive aria-hidden='true' />
                    Match case
                </button>
                {sources.length > 1 && (
                    <label className='log-window'>
                        <span>Source</span>
                        <select
                            className='outline-btn'
                            value={filter.source ?? ''}
                            onChange={(event) => onChange({ ...filter, source: event.target.value || null })}
                        >
                            <option value=''>All sources</option>
                            {sources.map((source) => (
                                <option key={source} value={source}>
                                    {source}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
            </div>
            {error !== undefined && (
                <p id={errorId} role='alert' className='log-filter-error'>
                    {error} The previous filter stays in effect.
                </p>
            )}
        </div>
    )
}
