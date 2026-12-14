'use client'

import { Button } from '@/components/ui/button'
import { NumberStepper } from '@/components/ui/number-stepper'
import { useSession } from '@/lib/use-session'
import { NoDataSelect } from './NoDataSelect'
import { useMemoryGrowthRule } from './memory-growth-client'
import { MEMORY_GROWTH_FIELDS, MEMORY_GROWTH_RULE_NAME, MEMORY_GROWTH_TEMPLATE } from './memory-growth-rule'

/**
 * Alert rule option for sustained memory growth. The rule is evaluated by the server from its own memory history, so
 * it works whichever device evaluates the host alerts. The template switches it on with the defaults of the plan.
 */
export function MemoryGrowthRuleEditor() {
    const user = useSession().data?.user.id
    const { config, busy, error, save } = useMemoryGrowthRule(user)
    if (!user) return null
    return (
        <section aria-labelledby='memory-growth-rule' className='grid gap-3 border-t border-border pt-4'>
            <h2 id='memory-growth-rule' className='font-semibold'>
                {MEMORY_GROWTH_RULE_NAME}
            </h2>
            <p className='text-sm text-muted-foreground'>
                Alerts when the memory of a workload keeps rising in a steady line, which points to a leak. Flat or
                noisy memory, a single step, restarts and gaps in the data never fire it. The NodeStats server checks it
                around the clock from its own history of the reported memory.
            </p>
            {!config ? (
                <p className='text-sm text-muted-foreground' role='status'>
                    Loading rule…
                </p>
            ) : (
                <>
                    <label className='flex items-center gap-2 text-sm'>
                        <input
                            className='accent-primary'
                            type='checkbox'
                            checked={config.enabled}
                            disabled={busy}
                            onChange={(event) => void save({ enabled: event.target.checked })}
                        />
                        Alert on {MEMORY_GROWTH_RULE_NAME.toLowerCase()}
                    </label>
                    <div className='grid gap-3 sm:grid-cols-2'>
                        {MEMORY_GROWTH_FIELDS.map((field) => (
                            <NumberStepper
                                key={field.key}
                                label={field.label}
                                min={field.min}
                                max={field.max}
                                suffix={field.suffix}
                                value={field.read(config)}
                                disabled={busy || !config.enabled}
                                onChange={(value) => void save(field.write(value))}
                            />
                        ))}
                        <NoDataSelect
                            label='When the memory history is missing'
                            value={config.noData}
                            disabled={busy || !config.enabled}
                            onChange={(noData) => void save({ noData })}
                        />
                    </div>
                    <div>
                        <Button
                            type='button'
                            variant='outline'
                            disabled={busy}
                            onClick={() => void save(MEMORY_GROWTH_TEMPLATE)}
                        >
                            {config.enabled
                                ? 'Reset to template defaults'
                                : `Enable the ${MEMORY_GROWTH_RULE_NAME} template`}
                        </Button>
                    </div>
                </>
            )}
            {error && (
                <p role='alert' className='text-sm text-destructive'>
                    {error}
                </p>
            )}
        </section>
    )
}
