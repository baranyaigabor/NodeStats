import { Body, Container, Head, Heading, Hr, Html, Img, Preview, Section, Text } from '@react-email/components'
import React from 'react'
import { readFileSync } from 'node:fs'

export const accountLogo = {
    filename: 'nodestats.png',
    contentType: 'image/png',
    contentId: 'nodestats-logo@nodestats.hu',
    content: readFileSync(new URL('./nodestats.png', import.meta.url)),
}

type AccountEmailProps = {
    appName: string
    preview: string
    title: string
    description: string
    assistance: string
    children: React.ReactNode
}

export const emailColors = {
    background: '#121316',
    card: '#1c1d20',
    border: '#393a40',
    text: '#faf9f8',
    muted: '#bfbfc6',
    accent: '#ff783d',
    accentText: '#1c1715',
}

export const noteStyle: React.CSSProperties = {
    color: emailColors.muted,
    fontSize: '14px',
    lineHeight: '22px',
    margin: '0',
}

const h = React.createElement

export function AccountEmail({ appName, preview, title, description, assistance, children }: AccountEmailProps) {
    return h(
        Html,
        { lang: 'en' },
        h(Head, null, h('meta', { name: 'color-scheme', content: 'dark' })),
        h(Preview, null, preview),
        h(
            Body,
            {
                style: {
                    margin: 0,
                    backgroundColor: emailColors.background,
                    fontFamily: 'Arial, "Helvetica Neue", sans-serif',
                },
            },
            h(
                Container,
                { style: { margin: '0 auto', maxWidth: '520px', padding: '36px 16px' } },
                h(
                    Section,
                    { style: { margin: '0 0 18px' } },
                    h(
                        'table',
                        { role: 'presentation', cellPadding: 0, cellSpacing: 0 },
                        h(
                            'tbody',
                            null,
                            h(
                                'tr',
                                null,
                                h(
                                    'td',
                                    { style: { paddingRight: '10px' } },
                                    h(Img, {
                                        src: 'cid:' + accountLogo.contentId,
                                        alt: '',
                                        width: 28,
                                        height: 28,
                                        style: { display: 'block', borderRadius: '6px' },
                                    }),
                                ),
                                h(
                                    'td',
                                    { style: { color: emailColors.text, fontSize: '17px', fontWeight: 700 } },
                                    appName,
                                ),
                            ),
                        ),
                    ),
                ),
                h(
                    Section,
                    {
                        style: {
                            backgroundColor: emailColors.card,
                            border: `1px solid ${emailColors.border}`,
                            borderTop: `3px solid ${emailColors.accent}`,
                            borderRadius: '12px',
                            padding: '28px 24px',
                        },
                    },
                    h(
                        Heading,
                        {
                            as: 'h1',
                            style: {
                                color: emailColors.text,
                                fontSize: '27px',
                                lineHeight: '34px',
                                letterSpacing: '-0.5px',
                                margin: '0 0 10px',
                            },
                        },
                        title,
                    ),
                    h(Text, { style: { ...noteStyle, fontSize: '16px', lineHeight: '24px' } }, description),
                    children,
                    h(Hr, { style: { borderColor: emailColors.border, margin: '24px 0 16px' } }),
                    h(Text, { style: noteStyle }, assistance),
                ),
            ),
        ),
    )
}
