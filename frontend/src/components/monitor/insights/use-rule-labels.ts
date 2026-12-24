'use client'

import { useEffect, useMemo, useState } from 'react'
import type { AuditRule, ProcessRule, UptimeRule } from '@fullstack-starter/shared'
import { readAuditRules } from '../network/audit-client'
import { readProcessRules } from '../processes/process-rule-client'
import { readUptimeRules } from '../uptime/uptime-client'
import { buildRuleLabels, type NodeNames, type RuleLabels } from './rule-labels'

/** A node as a list of snoozes knows it: its id, its name and the other ids of the same machine. */
export interface NamedNode {
    readonly id: string
    readonly name: string
    readonly aliases?: readonly string[]
}

interface LoadedRules {
    readonly uptime: readonly UptimeRule[]
    readonly audit: readonly AuditRule[]
    readonly processes: readonly ProcessRule[]
}

const NO_RULES: LoadedRules = { uptime: [], audit: [], processes: [] }

function settledOrEmpty<Rule>(result: PromiseSettledResult<Rule[]>): readonly Rule[] {
    return result.status === 'fulfilled' ? result.value : []
}

async function loadRules(signal: AbortSignal): Promise<LoadedRules> {
    const [uptime, audit, processes] = await Promise.allSettled([
        readUptimeRules(signal),
        readAuditRules(signal),
        readProcessRules(signal),
    ])
    return {
        uptime: settledOrEmpty(uptime),
        audit: settledOrEmpty(audit),
        processes: settledOrEmpty(processes),
    }
}

function toNodeNames(nodes: readonly NamedNode[]): NodeNames {
    const names = new Map<string, string>()
    for (const node of nodes) for (const id of [node.id, ...(node.aliases ?? [])]) names.set(id, node.name)
    return names
}

/**
 * Reads the uptime, failed authentication and process rules of the account once and describes them by the key a rule
 * snooze uses. A list that cannot be read leaves its rules out, so their snoozes show the generic wording instead of a
 * wrong name, and the rules are read again when the component mounts again.
 * @param nodes Nodes of the account, so a rule can name the node it covers.
 */
export function useRuleLabels(nodes: readonly NamedNode[]): RuleLabels {
    const [rules, setRules] = useState<LoadedRules>(NO_RULES)
    useEffect(() => {
        const controller = new AbortController()
        loadRules(controller.signal).then((loaded) => {
            if (!controller.signal.aborted) setRules(loaded)
        })
        return () => controller.abort()
    }, [])
    return useMemo(() => buildRuleLabels({ ...rules, nodeNames: toNodeNames(nodes) }), [rules, nodes])
}
