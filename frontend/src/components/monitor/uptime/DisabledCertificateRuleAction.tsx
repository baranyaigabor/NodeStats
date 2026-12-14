'use client'

import { LuBellPlus } from 'react-icons/lu'
import { UPTIME_TLS_DEFAULT_DAYS } from '@fullstack-starter/shared'

/**
 * The certificate rule action of a check on the local desktop machine. The rule lives on the server and the machine
 * is not a node of a server, so the action stays visible but disabled and points at the text that says what it
 * requires.
 * @param props.describedBy Id of the text that explains what the action requires.
 */
export default function DisabledCertificateRuleAction({ describedBy }: { describedBy: string }) {
    return (
        <span className='uptime-rule-action'>
            <button type='button' className='insight-link' disabled aria-describedby={describedBy}>
                <LuBellPlus aria-hidden='true' />
                {`Create ${UPTIME_TLS_DEFAULT_DAYS} day certificate rule`}
            </button>
        </span>
    )
}
