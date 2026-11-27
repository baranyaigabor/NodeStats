import { Section, Text } from '@react-email/components'
import { render } from '@react-email/render'
import React from 'react'
import { AccountEmail, emailColors, noteStyle } from './account-email.js'

type SignInCodeEmailProps = {
    appName: string
    code: string
    expiresInMinutes: number
}

const h = React.createElement

export async function renderSignInCodeEmail({ appName, code, expiresInMinutes }: SignInCodeEmailProps) {
    const title = 'Your sign-in code'
    const description = `Enter this code in ${appName} to finish signing in.`
    const expiry = `This code expires in ${expiresInMinutes} minutes. Keep it to yourself.`
    const assistance = 'If you didn’t try to sign in, you can ignore this email.'
    const email = h(AccountEmail, {
        appName,
        title,
        description,
        preview: `Finish signing in with your verification code. It expires in ${expiresInMinutes} minutes.`,
        assistance,
        children: h(
            React.Fragment,
            null,
            h(
                Section,
                {
                    style: {
                        backgroundColor: emailColors.background,
                        border: `1px solid ${emailColors.border}`,
                        borderRadius: '8px',
                        margin: '20px 0 12px',
                    },
                },
                h(
                    Text,
                    {
                        style: {
                            color: emailColors.accent,
                            fontFamily: '"Courier New", Courier, monospace',
                            fontSize: '32px',
                            fontWeight: 700,
                            letterSpacing: '6px',
                            lineHeight: '40px',
                            margin: '16px 0',
                            textAlign: 'center',
                        },
                    },
                    code,
                ),
            ),
            h(Text, { style: noteStyle }, expiry),
        ),
    })

    return {
        html: await render(email),
        text: [title, description, code, expiry, assistance].join('\n\n'),
    }
}
