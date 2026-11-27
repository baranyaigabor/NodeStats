import { Button, Link, Text } from '@react-email/components'
import { render } from '@react-email/render'
import React from 'react'
import { AccountEmail, emailColors, noteStyle } from './account-email.js'

type ResetPasswordEmailProps = {
    appName: string
    resetUrl: string
    expiresInMinutes: number
}

const h = React.createElement

export async function renderResetPasswordEmail({ appName, resetUrl, expiresInMinutes }: ResetPasswordEmailProps) {
    const title = 'Reset your password'
    const description = `Use the link below to choose a new password for your ${appName} account.`
    const expiry = `This link expires in ${expiresInMinutes} minutes.`
    const assistance = 'If you didn’t request a password reset, you can ignore this email.'
    const email = h(AccountEmail, {
        appName,
        title,
        description,
        preview: `Choose a new password for your account. ${expiry}`,
        assistance,
        children: h(
            React.Fragment,
            null,
            h(
                Button,
                {
                    href: resetUrl,
                    style: {
                        backgroundColor: emailColors.accent,
                        color: emailColors.accentText,
                        borderRadius: '8px',
                        fontSize: '15px',
                        lineHeight: '20px',
                        fontWeight: 700,
                        padding: '13px 20px',
                        margin: '20px 0 12px',
                        textDecoration: 'none',
                    },
                },
                'Reset password',
            ),
            h(Text, { style: noteStyle }, expiry),
            h(
                Text,
                { style: { ...noteStyle, marginTop: '16px' } },
                'If the button doesn’t work, copy and paste this link into your browser.',
                h('br'),
                h(Link, { href: resetUrl, style: { color: emailColors.accent, wordBreak: 'break-all' } }, resetUrl),
            ),
        ),
    })

    return {
        html: await render(email),
        text: [title, description, resetUrl, expiry, assistance].join('\n\n'),
    }
}
