'use client'

import { HostNoDataSettings } from '@/components/monitor/anomaly/HostNoDataSettings'
import { MemoryGrowthRuleEditor } from '@/components/monitor/anomaly/MemoryGrowthRuleEditor'
import { ProcessAlertRules } from '@/components/monitor/processes/ProcessAlertRules'
import type { ProcessRuleNode } from '@/components/monitor/processes/ProcessRuleEditor'
import { NumberStepper } from '@/components/ui/number-stepper'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'

export function AlertSettings({
    rules,
    save,
    nodes = [],
}: {
    rules: AlertPreferences
    save: (rules: AlertPreferences) => void
    /** Nodes of the account, so a process alert rule can name the node it watches. */
    nodes?: readonly ProcessRuleNode[]
}) {
    const steps = [
        ['durationSeconds', 'Metric alert duration', 1, 3600, ' s'],
        ['offlineSeconds', 'Confirmed offline duration', 1, 3600, ' s'],
        ['uploadThreshold', 'Upload threshold', 1, 100000, ' MiB/s'],
        ['downloadThreshold', 'Download threshold', 1, 100000, ' MiB/s'],
        ['diskThreshold', 'Reported disk usage threshold', 50, 100, '%'],
        ['restartCount', 'Observed stop/start cycles', 2, 20, ''],
        ['restartMinutes', 'Stop/start observation window', 1, 60, ' min'],
        ['cooldownMinutes', 'Minimum time between notifications for the same host and rule', 0, 1440, ' min'],
    ] as const
    return (
        <>
            {(
                [
                    ['upload', 'Network upload'],
                    ['download', 'Network download'],
                    ['disk', 'Storage usage'],
                    ['restarts', 'Alert on repeated workload stop/start cycles'],
                    ['smartFailure', 'Alert when a drive reports a SMART failure'],
                    ['memoryEcc', 'Alert on uncorrected memory errors'],
                    ['stabilityFailure', 'Alert when a stability test finds errors'],
                    ['recovery', 'Notify on recovery'],
                ] as const
            ).map(([key, label]) => (
                <label key={key} className='flex items-center gap-2 text-sm'>
                    <input
                        className='accent-primary'
                        type='checkbox'
                        checked={rules[key]}
                        onChange={(e) => save({ ...rules, [key]: e.target.checked })}
                    />
                    {label}
                </label>
            ))}
            <p className='text-sm text-muted-foreground'>
                Stop/start cycles require consecutive observations of the same workload running, stopped and running
                again. Restart counters are unavailable. Disk rules use the disk usage reading shown in the quick panel.
            </p>
            <p className='text-sm text-muted-foreground'>
                Hardware health alerts fire on a critical verdict of the machine itself. Other nodes are covered by
                server evaluation. Warnings are shown in the health card but never alert.
            </p>
            <div className='grid gap-3 sm:grid-cols-2'>
                {steps.map(([key, label, min, max, suffix]) => (
                    <NumberStepper
                        key={key}
                        label={label}
                        min={min}
                        max={max}
                        suffix={suffix}
                        value={rules[key]}
                        disabled={
                            key === 'uploadThreshold'
                                ? !rules.upload
                                : key === 'downloadThreshold'
                                  ? !rules.download
                                  : key === 'diskThreshold'
                                    ? !rules.disk
                                    : key === 'restartCount' || key === 'restartMinutes'
                                      ? !rules.restarts
                                      : key === 'offlineSeconds'
                                        ? !rules.offline
                                        : false
                        }
                        onChange={(v) => save({ ...rules, [key]: v })}
                    />
                ))}
            </div>
            <HostNoDataSettings />
            <MemoryGrowthRuleEditor />
            <ProcessAlertRules nodes={nodes} />
        </>
    )
}
