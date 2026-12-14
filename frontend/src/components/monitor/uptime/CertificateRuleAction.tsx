'use client'

import { useState } from 'react'
import { LuBellPlus } from 'react-icons/lu'
import { UPTIME_TLS_DEFAULT_DAYS } from '@fullstack-starter/shared'
import { InsightPill } from '../insights/InsightParts'
import { createCertificateRule } from './uptime-client'
import { ruleCoverage, type RulesReading } from './uptime-model'

type Submission = { readonly status: 'idle' | 'sending' } | { readonly status: 'failed'; readonly message: string }

function failureMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'The rule could not be created.'
}

/**
 * Creates the 14 day certificate rule of a check with the alert rule template of the server. The action is offered
 * only once the existing rules are known and none covers the check, and it is disabled while a request runs, so it
 * cannot create a duplicate.
 * @param props.nodeId Node of the check.
 * @param props.checkName Name of the check.
 * @param props.rules What is known about the rules of the account.
 * @param props.onCreated Called after the rule exists, to read the rules again.
 */
export default function CertificateRuleAction({
    nodeId,
    checkName,
    rules,
    onCreated,
}: {
    nodeId: string
    checkName: string
    rules: RulesReading
    onCreated: () => void
}) {
    const [submission, setSubmission] = useState<Submission>({ status: 'idle' })
    const coverage = ruleCoverage(rules, nodeId, checkName)
    const create = async () => {
        setSubmission({ status: 'sending' })
        try {
            await createCertificateRule(nodeId, checkName)
            setSubmission({ status: 'idle' })
            onCreated()
        } catch (error) {
            setSubmission({ status: 'failed', message: failureMessage(error) })
        }
    }
    switch (coverage.state) {
        case 'checking':
            return <span className='insight-muted'>Checking alert rules…</span>
        case 'unavailable':
            return (
                <span className='insight-muted' title={coverage.message}>
                    Alert rules unavailable
                </span>
            )
        case 'covered':
            return (
                <InsightPill tone='ok' title='An enabled certificate rule covers this check.'>
                    Alert {coverage.rule.daysBefore} d before expiry
                </InsightPill>
            )
        case 'missing':
            return (
                <span className='uptime-rule-action'>
                    <button
                        type='button'
                        className='insight-link'
                        disabled={submission.status === 'sending'}
                        onClick={create}
                    >
                        <LuBellPlus aria-hidden='true' />
                        {submission.status === 'sending'
                            ? 'Creating…'
                            : `Create ${UPTIME_TLS_DEFAULT_DAYS} day certificate rule`}
                    </button>
                    {submission.status === 'failed' && (
                        <span role='alert' className='uptime-rule-error'>
                            {submission.message}
                        </span>
                    )}
                </span>
            )
        default: {
            const unreachable: never = coverage
            return unreachable
        }
    }
}
