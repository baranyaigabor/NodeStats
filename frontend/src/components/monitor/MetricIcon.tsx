import {
    LuCircleGauge,
    LuCpu,
    LuEthernetPort,
    LuHardDrive,
    LuMemoryStick,
    LuServer,
    LuThermometer,
    LuZap,
} from 'react-icons/lu'
import type { Group } from './data'

const icons = {
    cpu: LuCpu,
    gpu: LuCircleGauge,
    memory: LuMemoryStick,
    power: LuZap,
    temperature: LuThermometer,
    storage: LuHardDrive,
    network: LuEthernetPort,
    system: LuServer,
}

export default function MetricIcon({ group, compact = false }: { group: Group; compact?: boolean }) {
    const Icon = icons[group]
    return (
        <span className={compact ? 'sensor-icon compact' : 'sensor-icon'} data-group={group} aria-hidden='true'>
            <Icon />
        </span>
    )
}
