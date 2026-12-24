import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { LuBellRing, LuHash, LuMail, LuWebhook } from 'react-icons/lu'
import { SiDiscord, SiTelegram } from 'react-icons/si'
import { monitor } from '@/components/monitor/data'
import { isDesktop } from '@/lib/native/platform'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
    desktopPlatform,
    type AlertChannel,
    type AlertChannelState,
    type AlertChannelStates,
    type AlertDestinations,
} from '@/lib/native/desktop'
import { defaultIncludeLikelyCause, likelyCausePrivacyNote } from './likely-cause'

const channels = [
    {
        id: 'discord',
        name: 'Discord',
        Icon: SiDiscord,
        help: 'Copy the webhook URL from the destination channel’s integrations.',
    },
    {
        id: 'telegram',
        name: 'Telegram',
        Icon: SiTelegram,
        help: 'Add your bot to the destination chat, then enter its token and the chat ID. Start a conversation with the bot first for a direct message.',
    },
    {
        id: 'slack',
        name: 'Slack',
        Icon: LuHash,
        help: 'Enable Incoming Webhooks in your Slack app, add a webhook to the destination channel, then paste its URL.',
    },
    {
        id: 'email',
        name: 'Email',
        Icon: LuMail,
        help: 'Use an SMTP account to send to one address. Check your mail provider for the correct encryption, port and password.',
    },
    {
        id: 'ntfy',
        name: 'ntfy',
        Icon: LuBellRing,
        help: 'Enter the topic to publish to. Leave the server empty to use ntfy.sh, or enter your own HTTPS server. Add an access token for protected topics.',
    },
    {
        id: 'webhook',
        name: 'Webhook',
        Icon: LuWebhook,
        help: 'NodeStats sends a JSON POST to a public HTTPS URL. Add a secret to receive a signed X-NodeStats-Signature header, and one optional header for your own authentication.',
    },
] as const

function channelError(error: unknown, fallback: string) {
    if (!(error instanceof Error)) return fallback
    return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') || fallback
}

type DeliveryNode = { id: string; name: string; aliases?: string[] }

export function NotificationChannels({
    user,
    email,
    nodes,
    loadingNodes = false,
}: {
    user?: string
    email?: string
    nodes: DeliveryNode[]
    loadingNodes?: boolean
}) {
    const [states, setStates] = useState<AlertChannelStates>()
    const [error, setError] = useState('')
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
        let active = true
        async function read() {
            if (!isDesktop) return monitor<AlertChannelStates>('/notification-channels')
            const platform = desktopPlatform()
            if (!platform?.notificationChannels)
                throw new Error('Delivery settings are unavailable in this app version.')
            return platform.notificationChannels(user)
        }
        void read()
            .then((result) => {
                if (active) setStates(result)
            })
            .catch((cause) => {
                if (active) setError(channelError(cause, 'Could not load delivery settings.'))
            })
        return () => {
            active = false
        }
    }, [attempt, user])

    return (
        <section aria-labelledby='delivery-channels' className='grid gap-3'>
            <h2 id='delivery-channels' className='font-semibold'>
                Delivery channels
            </h2>
            <p className='text-sm text-muted-foreground'>
                {isDesktop
                    ? 'Destinations are saved on this device and receive alerts while the desktop app is running.'
                    : 'Destinations are saved to your account and receive workspace alerts while a browser workspace is open.'}{' '}
                New nodes are included in each enabled channel by default.
            </p>
            {error ? (
                <div className='grid gap-2'>
                    <p role='alert' className='text-sm text-destructive'>
                        {error}
                    </p>
                    <Button
                        className='w-fit'
                        type='button'
                        size='sm'
                        variant='outline'
                        onClick={() => {
                            setError('')
                            setAttempt((previous) => previous + 1)
                        }}
                    >
                        Retry
                    </Button>
                </div>
            ) : states ? (
                <div className='divide-y divide-border rounded-md border border-border'>
                    {channels
                        .filter(({ id }) => states[id])
                        .map(({ id, name, help, Icon }) => (
                            <ChannelSettings
                                key={id}
                                channel={id}
                                user={user}
                                email={email}
                                nodes={nodes}
                                loadingNodes={loadingNodes}
                                initial={states[id]}
                                name={name}
                                help={help}
                                icon={<Icon className='size-4' aria-hidden='true' />}
                            />
                        ))}
                </div>
            ) : (
                <p role='status' className='text-sm text-muted-foreground'>
                    Loading delivery settings…
                </p>
            )}
        </section>
    )
}

function ChannelSettings({
    channel,
    name,
    help,
    user,
    email,
    nodes,
    loadingNodes,
    icon,
    initial,
}: {
    channel: AlertChannel
    name: string
    help: string
    user?: string
    email?: string
    nodes: DeliveryNode[]
    loadingNodes: boolean
    icon: ReactNode
    initial: AlertChannelState
}) {
    const [state, setState] = useState(initial)
    const [editing, setEditing] = useState(false)
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState<{ error: boolean; message: string }>()
    const editButton = useRef<HTMLButtonElement>(null)
    const deliveryToggle = useRef<HTMLInputElement>(null)
    const restoreFocus = useRef(false)

    useEffect(
        () =>
            desktopPlatform()?.onNotificationChannelStatus?.((event) => {
                if (event.account !== user || event.channel !== channel) return
                setState((previous) =>
                    previous.lastError === event.lastError ? previous : { ...previous, lastError: event.lastError },
                )
            }),
        [channel, user],
    )

    useEffect(() => {
        if (busy || editing || !restoreFocus.current) return
        restoreFocus.current = false
        const target = editButton.current ?? deliveryToggle.current
        target?.focus()
    }, [busy, editing])

    async function run(action: () => Promise<void>, success: string, progress?: string) {
        setBusy(true)
        setFeedback(progress ? { error: false, message: progress } : undefined)
        try {
            await action()
            setFeedback({ error: false, message: success })
        } catch (error) {
            setFeedback({ error: true, message: channelError(error, 'Could not update this delivery channel.') })
        } finally {
            setBusy(false)
        }
    }

    const webPath = '/notification-channels/' + channel
    const accountEmail = !isDesktop && channel === 'email'
    const excludedNodeIds = state.excludedNodeIds ?? []

    async function save(input: {
        enabled: boolean
        destination?: AlertDestinations[AlertChannel] | null
        excludedNodeIds?: string[]
        includeLikelyCause?: boolean
    }) {
        if (!isDesktop) {
            setState(await monitor<AlertChannelState>(webPath, 'PUT', input))
            return
        }
        const platform = desktopPlatform()
        if (!platform?.saveNotificationChannel) throw new Error('Desktop notification settings are unavailable.')
        setState(await platform.saveNotificationChannel(user, channel, input))
    }

    async function testDelivery() {
        if (!isDesktop) {
            await monitor(webPath + '/test', 'POST')
            return
        }
        const platform = desktopPlatform()
        if (!platform?.testNotificationChannel) throw new Error('Desktop notification settings are unavailable.')
        await platform.testNotificationChannel(user, channel)
    }

    function closeEditor() {
        restoreFocus.current = true
        setEditing(false)
    }

    const status = state.enabled ? 'On' : state.configured ? 'Off' : 'Not set up'
    return (
        <section
            id={'delivery-' + channel}
            aria-labelledby={'delivery-heading-' + channel}
            className='grid gap-3 p-3 sm:p-4'
        >
            <header className='flex items-center justify-between gap-3'>
                <h3 id={'delivery-heading-' + channel} className='flex items-center gap-2 text-sm font-medium'>
                    <span className='text-muted-foreground'>{icon}</span>
                    {name}
                </h3>
                <span className={state.enabled ? 'text-sm font-medium text-primary' : 'text-sm text-muted-foreground'}>
                    {status}
                </span>
            </header>
            {state.configured && (
                <label className='flex w-fit items-center gap-2 text-sm'>
                    <input
                        ref={deliveryToggle}
                        className='accent-primary'
                        type='checkbox'
                        checked={state.enabled}
                        disabled={busy || editing}
                        onChange={(event) => {
                            const enabled = event.target.checked
                            void run(() => save({ enabled }), enabled ? 'Delivery enabled.' : 'Delivery disabled.')
                        }}
                    />
                    Deliver alerts to {name}
                </label>
            )}
            {state.configured && (
                <label className='flex w-fit max-w-prose items-start gap-2 text-sm'>
                    <input
                        aria-label='Include likely cause'
                        className='mt-1 accent-primary'
                        type='checkbox'
                        checked={state.includeLikelyCause}
                        disabled={busy || editing}
                        onChange={(event) => {
                            const includeLikelyCause = event.target.checked
                            void run(
                                () => save({ enabled: state.enabled, includeLikelyCause }),
                                includeLikelyCause ? 'Likely cause included.' : 'Likely cause left out.',
                            )
                        }}
                    />
                    <span className='grid gap-0.5'>
                        Include likely cause
                        <span className='text-xs text-muted-foreground'>{likelyCausePrivacyNote}</span>
                    </span>
                </label>
            )}
            {state.configured && accountEmail && email && (
                <p className='break-words text-sm text-muted-foreground'>{email}</p>
            )}
            {state.configured && state.destination && (
                <p className='break-words text-sm text-muted-foreground'>{state.destination.label}</p>
            )}
            {state.enabled && (
                <fieldset className='grid min-w-0 gap-2'>
                    <legend className='text-xs font-medium text-muted-foreground'>Nodes for {name}</legend>
                    {nodes.length ? (
                        <ul className='max-h-52 divide-y divide-border overflow-y-auto rounded-md border border-border'>
                            {nodes.map(({ id, name: nodeName, aliases = [] }) => {
                                const nodeIds = [id, ...aliases]
                                const checked = nodeIds.every((nodeId) => !excludedNodeIds.includes(nodeId))
                                return (
                                    <li key={id}>
                                        <label className='flex min-h-9 items-center gap-2 px-3 py-1 text-sm'>
                                            <input
                                                className='accent-primary'
                                                type='checkbox'
                                                checked={checked}
                                                disabled={busy || editing}
                                                onChange={(event) => {
                                                    const include = event.target.checked
                                                    void run(
                                                        () =>
                                                            save({
                                                                enabled: true,
                                                                excludedNodeIds: include
                                                                    ? excludedNodeIds.filter(
                                                                          (excluded) => !nodeIds.includes(excluded),
                                                                      )
                                                                    : [...new Set([...excludedNodeIds, ...nodeIds])],
                                                            }),
                                                        include ? 'Node included.' : 'Node excluded.',
                                                    )
                                                }}
                                            />
                                            <span className='min-w-0 break-words'>{nodeName}</span>
                                        </label>
                                    </li>
                                )
                            })}
                        </ul>
                    ) : (
                        <p className='text-sm text-muted-foreground'>
                            {loadingNodes ? 'Loading nodes…' : 'No nodes available.'}
                        </p>
                    )}
                </fieldset>
            )}
            <div className='flex flex-wrap gap-2'>
                {(!accountEmail || !state.configured) && (
                    <Button
                        ref={editButton}
                        className={state.configured ? undefined : 'w-32'}
                        size='sm'
                        type='button'
                        variant='outline'
                        disabled={busy}
                        aria-expanded={editing}
                        onClick={() => setEditing((previous) => !previous)}
                    >
                        {state.configured ? 'Replace destination' : 'Set up ' + name}
                    </Button>
                )}
                {state.configured && (
                    <>
                        <Button
                            size='sm'
                            type='button'
                            variant='outline'
                            disabled={busy || editing}
                            onClick={() => void run(testDelivery, 'Test message sent.', 'Sending test message…')}
                        >
                            Send test to {name}
                        </Button>
                        <Button
                            size='sm'
                            type='button'
                            variant='ghost'
                            disabled={busy || editing}
                            onClick={() =>
                                void run(async () => {
                                    await save({ enabled: false, destination: null })
                                    restoreFocus.current = true
                                }, 'Destination removed.')
                            }
                        >
                            Remove destination
                        </Button>
                    </>
                )}
            </div>
            {editing && (
                <>
                    <p className='text-sm text-muted-foreground'>
                        {accountEmail ? 'NodeStats sends alerts to the verified email address on your account.' : help}
                    </p>
                    {accountEmail ? (
                        <div className='flex flex-wrap items-center gap-2'>
                            <Button
                                size='sm'
                                type='button'
                                disabled={busy}
                                onClick={() =>
                                    void run(async () => {
                                        setState(
                                            await monitor<AlertChannelState>(webPath, 'PUT', {
                                                enabled: true,
                                                destination: {},
                                                ...(state.configured
                                                    ? {}
                                                    : { includeLikelyCause: defaultIncludeLikelyCause(channel) }),
                                            }),
                                        )
                                        closeEditor()
                                    }, 'Email delivery enabled.')
                                }
                            >
                                Use account email
                            </Button>
                            <Button size='sm' type='button' variant='ghost' disabled={busy} onClick={closeEditor}>
                                Cancel
                            </Button>
                        </div>
                    ) : (
                        <DestinationForm
                            channel={channel}
                            busy={busy}
                            cancel={closeEditor}
                            save={(destination) =>
                                void run(async () => {
                                    await save({
                                        enabled: state.enabled,
                                        destination,
                                        ...(state.configured
                                            ? {}
                                            : { includeLikelyCause: defaultIncludeLikelyCause(channel) }),
                                    })
                                    closeEditor()
                                }, 'Destination saved.')
                            }
                        />
                    )}
                </>
            )}
            {state.lastError && (!feedback?.error || feedback.message !== state.lastError) && (
                <p role='status' className='text-sm text-destructive'>
                    {state.lastError}
                </p>
            )}
            {feedback && (
                <p
                    role={feedback.error ? 'alert' : 'status'}
                    className={feedback.error ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
                >
                    {feedback.message}
                </p>
            )}
        </section>
    )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
    return (
        <label className='grid min-w-0 gap-1 text-sm'>
            {label}
            {children}
        </label>
    )
}

function DestinationForm({
    channel,
    busy,
    cancel,
    save,
}: {
    channel: AlertChannel
    busy: boolean
    cancel: () => void
    save: (destination: AlertDestinations[AlertChannel]) => void
}) {
    const [security, setSecurity] = useState<AlertDestinations['email']['security']>('starttls')

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        const read = (key: string) => String(fields.get(key) ?? '')
        switch (channel) {
            case 'discord':
            case 'slack':
                save({ url: read('url') })
                break
            case 'telegram':
                save({ token: read('token'), chatId: read('chatId') })
                break
            case 'email':
                save({
                    host: read('host'),
                    port: Number(read('port')),
                    security,
                    username: read('username'),
                    password: read('password'),
                    from: read('from'),
                    to: read('to'),
                })
                break
            case 'ntfy':
                save({
                    ...(read('server').trim() && { server: read('server') }),
                    topic: read('topic'),
                    ...(read('token').trim() && { token: read('token') }),
                })
                break
            case 'webhook':
                save({
                    url: read('url'),
                    ...(read('secret') && { secret: read('secret') }),
                    ...(read('headerName').trim() && {
                        headers: [{ name: read('headerName'), value: read('headerValue') }],
                    }),
                })
                break
            default: {
                const unreachable: never = channel
                void unreachable
            }
        }
    }

    return (
        <form autoComplete='off' onSubmit={submit}>
            <fieldset disabled={busy} className='grid gap-3 border-t border-border pt-3'>
                {(channel === 'discord' || channel === 'slack') && (
                    <Field label={channel === 'slack' ? 'Slack incoming webhook URL' : 'Discord webhook URL'}>
                        <Input name='url' type='password' autoComplete='new-password' maxLength={512} required />
                    </Field>
                )}
                {channel === 'ntfy' && (
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Field label='ntfy topic'>
                            <Input name='topic' autoCapitalize='none' spellCheck={false} maxLength={64} required />
                        </Field>
                        <Field label='ntfy server (optional)'>
                            <Input
                                name='server'
                                type='url'
                                autoCapitalize='none'
                                spellCheck={false}
                                maxLength={512}
                                placeholder='https://ntfy.sh'
                            />
                        </Field>
                        <Field label='Access token (optional)'>
                            <Input name='token' type='password' autoComplete='new-password' maxLength={128} />
                        </Field>
                    </div>
                )}
                {channel === 'webhook' && (
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Field label='Webhook URL'>
                            <Input name='url' type='password' autoComplete='new-password' maxLength={2048} required />
                        </Field>
                        <Field label='Signing secret (optional, 16 or more characters)'>
                            <Input
                                name='secret'
                                type='password'
                                autoComplete='new-password'
                                minLength={16}
                                maxLength={256}
                            />
                        </Field>
                        <Field label='Header name (optional)'>
                            <Input name='headerName' autoCapitalize='none' spellCheck={false} maxLength={64} />
                        </Field>
                        <Field label='Header value'>
                            <Input name='headerValue' type='password' autoComplete='new-password' maxLength={512} />
                        </Field>
                    </div>
                )}
                {channel === 'telegram' && (
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Field label='Telegram bot token'>
                            <Input name='token' type='password' autoComplete='new-password' maxLength={256} required />
                        </Field>
                        <Field label='Telegram chat ID'>
                            <Input name='chatId' autoCapitalize='none' spellCheck={false} maxLength={128} required />
                        </Field>
                    </div>
                )}
                {channel === 'email' && (
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Field label='SMTP server'>
                            <Input name='host' autoCapitalize='none' spellCheck={false} maxLength={253} required />
                        </Field>
                        <Field label='Encryption'>
                            <select
                                className='h-8 rounded-lg border border-input bg-transparent px-2.5'
                                value={security}
                                onChange={(event) => setSecurity(event.target.value === 'tls' ? 'tls' : 'starttls')}
                            >
                                <option value='starttls'>STARTTLS</option>
                                <option value='tls'>TLS</option>
                            </select>
                        </Field>
                        <Field label='SMTP port'>
                            <Input
                                key={security}
                                name='port'
                                type='number'
                                min={1}
                                max={65535}
                                defaultValue={security === 'tls' ? 465 : 587}
                                required
                            />
                        </Field>
                        <Field label='SMTP username'>
                            <Input name='username' autoCapitalize='none' spellCheck={false} maxLength={512} required />
                        </Field>
                        <Field label='SMTP password'>
                            <Input
                                name='password'
                                type='password'
                                autoComplete='new-password'
                                maxLength={512}
                                required
                            />
                        </Field>
                        <Field label='From address'>
                            <Input name='from' type='email' maxLength={254} required />
                        </Field>
                        <Field label='Recipient email'>
                            <Input name='to' type='email' maxLength={254} required />
                        </Field>
                    </div>
                )}
                <div className='flex flex-wrap gap-2'>
                    <Button size='sm' type='submit'>
                        {busy ? 'Saving…' : 'Save destination'}
                    </Button>
                    <Button size='sm' type='button' variant='ghost' onClick={cancel}>
                        Cancel
                    </Button>
                </div>
            </fieldset>
        </form>
    )
}
