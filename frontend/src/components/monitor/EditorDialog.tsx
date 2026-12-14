'use client'
import Link from 'next/link'
import { Dialog } from 'radix-ui'
import { Combobox } from '@/components/ui/combobox'
import { useRef, useState, type SubmitEvent } from 'react'
import { LuFolder, LuLink, LuPencil, LuTimer, LuTrash2, LuX } from 'react-icons/lu'
import {
    formatRefreshInterval,
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
} from '@fullstack-starter/shared'
import {
    monitor,
    normalizeRefreshSecondsOnBlur,
    parseRefreshSecondsInput,
    refreshPresetsMs,
    sanitizeRefreshSecondsInput,
    type NodeInfo,
    type Tree,
} from './data'
import NodeUpdate from './NodeUpdate'
import type { Editor } from './Sidebar'

export type EditorDoneResult = { nodeId?: string; deletedFolder?: { id: string; movedNodes: number } }

export default function EditorDialog({
    editor,
    tree,
    open,
    close,
    done,
    onSaveRefresh,
}: {
    editor: Editor
    tree: Tree
    open: boolean
    close: () => void
    done: (result?: EditorDoneResult) => Promise<void>
    onSaveRefresh?: (node: NodeInfo, intervalMs: number | null, isLocal: boolean) => Promise<void>
}) {
    const node = editor.kind === 'node' || editor.kind === 'refresh' ? editor.node : undefined
    const folder = editor.kind === 'folder' ? editor.folder : undefined
    const refresh = editor.kind === 'refresh'
    const currentNode = node && (tree.nodes.find((candidate) => candidate.id === node.id) ?? node)
    const isLocalRefresh = editor.kind === 'refresh' && Boolean(editor.local)
    const defaultRefreshMs = isLocalRefresh ? MONITOR_REFRESH_LOCAL_DEFAULT_MS : MONITOR_REFRESH_DEFAULT_MS
    const [folderId, setFolderId] = useState(node?.folderId || '')
    const [position, setPosition] = useState(node?.position ?? folder?.position ?? 0)
    const [refreshSeconds, setRefreshSeconds] = useState(
        refresh
            ? String(Number(((node?.refreshIntervalMs ?? defaultRefreshMs) / 1000).toFixed(2)))
            : node?.refreshIntervalMs != null
              ? String(Number((node.refreshIntervalMs / 1000).toFixed(2)))
              : '',
    )
    const [pending, setPending] = useState<'save' | 'delete' | null>(null),
        [error, setError] = useState('')
    const busy = pending !== null
    const pair = editor.kind === 'pair'
    const initialInput = useRef<HTMLInputElement>(null)
    const title = pair
        ? 'Connect node'
        : refresh
          ? 'Refresh rate'
          : node
            ? 'Manage node'
            : folder
              ? 'Manage folder'
              : 'New folder'
    const places = node
        ? tree.nodes.filter((n) => n.id !== node.id && (n.folderId || '') === folderId).length + 1
        : tree.folders.length
    async function save(e: SubmitEvent<HTMLFormElement>) {
        e.preventDefault()
        if (busy) return
        setPending('save')
        setError('')
        try {
            let id: string | undefined
            if (refresh && node) {
                const parsed = parseRefreshSecondsInput(refreshSeconds)
                if (parsed === null) throw new Error('Enter a refresh interval between 0.01 and 60 seconds.')
                await onSaveRefresh?.(node, parsed, isLocalRefresh)
            } else {
                const values = new FormData(e.currentTarget)
                if (pair) {
                    const code = String(values.get('code')).toUpperCase().replace(/[\s-]/g, '')
                    id = (await monitor<{ nodeId: string }>('/pair/approve', 'POST', { code })).nodeId
                } else {
                    const name = String(values.get('name')).trim()
                    if (!name) throw new Error('Enter a name.')
                    if (node) {
                        const rawRefresh = refreshSeconds.trim()
                        let refreshIntervalMs: number | null = null
                        if (rawRefresh !== '') {
                            const parsed = parseRefreshSecondsInput(rawRefresh)
                            if (parsed === null) {
                                throw new Error('Enter a refresh interval between 0.01 and 60 seconds.')
                            }
                            refreshIntervalMs = parsed
                        }
                        await monitor('/nodes/' + node.id, 'PATCH', {
                            name,
                            folderId: folderId || null,
                            position,
                            refreshIntervalMs,
                        })
                    } else if (folder) {
                        await monitor('/folders/' + folder.id, 'PATCH', { name, position })
                    } else {
                        await monitor('/folders', 'POST', { name })
                    }
                }
            }
            await done(id ? { nodeId: id } : undefined)
            close()
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save.')
            setPending(null)
        }
    }
    async function resetRefresh() {
        if (!refresh || !node || busy) return
        setPending('save')
        setError('')
        try {
            await onSaveRefresh?.(node, null, isLocalRefresh)
            await done()
            close()
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save.')
            setPending(null)
        }
    }
    async function removeFolder() {
        if (!folder || busy) return
        setPending('delete')
        setError('')
        try {
            const movedNodes = tree.nodes.filter((n) => n.folderId === folder.id).length
            await monitor('/folders/' + folder.id, 'DELETE')
            await done({ deletedFolder: { id: folder.id, movedNodes } })
            close()
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete folder.')
            setPending(null)
        }
    }
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(v) => {
                if (!v && !busy) close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content
                    className='sheet'
                    aria-describedby={pair ? 'pair-help' : refresh ? 'refresh-help' : undefined}
                    onOpenAutoFocus={(event) => {
                        if (!initialInput.current) return
                        event.preventDefault()
                        initialInput.current.focus()
                    }}
                >
                    <div className='sheet-head'>
                        <span className='sheet-icon'>
                            {pair ? <LuLink /> : refresh ? <LuTimer /> : node ? <LuPencil /> : <LuFolder />}
                        </span>
                        <Dialog.Close asChild>
                            <button className='icon-btn' disabled={busy} aria-label='Close'>
                                <LuX />
                            </button>
                        </Dialog.Close>
                    </div>
                    <Dialog.Title>{title}</Dialog.Title>
                    {pair && (
                        <Dialog.Description id='pair-help'>
                            Enter the pairing code from the remote NodeStats client.{' '}
                            <Link href='/downloads' className='underline' onClick={close}>
                                Get the client
                            </Link>
                        </Dialog.Description>
                    )}
                    {refresh && node && (
                        <Dialog.Description id='refresh-help'>
                            Set how often {node.name} updates live readings (0.01 to 60 seconds).
                        </Dialog.Description>
                    )}
                    <form onSubmit={save}>
                        {pair ? (
                            <label>
                                Pairing code
                                <input
                                    ref={initialInput}
                                    name='code'
                                    placeholder='XXXXXXXX'
                                    className='code-input'
                                    autoComplete='one-time-code'
                                    autoCapitalize='characters'
                                    required
                                    minLength={8}
                                    maxLength={12}
                                />
                                <small>Enter the code printed by your client.</small>
                            </label>
                        ) : refresh ? (
                            <>
                                <label>
                                    Interval (seconds)
                                    <div className='refresh-input-row'>
                                        <input
                                            ref={initialInput}
                                            name='refreshSeconds'
                                            type='text'
                                            inputMode='decimal'
                                            value={refreshSeconds}
                                            onChange={(event) =>
                                                setRefreshSeconds((previous) =>
                                                    sanitizeRefreshSecondsInput(event.target.value, previous),
                                                )
                                            }
                                            onBlur={() =>
                                                setRefreshSeconds((previous) => normalizeRefreshSecondsOnBlur(previous))
                                            }
                                            placeholder='0.01 – 60'
                                            required
                                            autoComplete='off'
                                        />
                                        <span aria-hidden='true'>s</span>
                                    </div>
                                    <small>Any value from 0.01s to 60s (up to two decimals).</small>
                                </label>
                                <div className='refresh-presets' role='group' aria-label='Quick refresh presets'>
                                    {refreshPresetsMs.map((ms) => {
                                        const secondsText = String(Number((ms / 1000).toFixed(2)))
                                        const active = parseRefreshSecondsInput(refreshSeconds) === ms
                                        return (
                                            <button
                                                key={ms}
                                                type='button'
                                                className={'outline-btn' + (active ? ' active' : '')}
                                                onClick={() => {
                                                    setRefreshSeconds(secondsText)
                                                    setError('')
                                                }}
                                            >
                                                {formatRefreshInterval(ms)}
                                            </button>
                                        )
                                    })}
                                </div>
                            </>
                        ) : (
                            <label>
                                {node ? 'Node name' : 'Folder name'}
                                <input
                                    ref={!node && !folder ? initialInput : undefined}
                                    name='name'
                                    defaultValue={node?.name || folder?.name}
                                    required
                                    maxLength={160}
                                    autoComplete='off'
                                />
                            </label>
                        )}
                        {!refresh && node && (
                            <Combobox
                                label='Folder'
                                value={folderId}
                                options={[
                                    { value: '', label: 'Ungrouped' },
                                    ...tree.folders.map(({ id, name }) => ({ value: id, label: name })),
                                ]}
                                onChange={(nextFolder) => {
                                    setFolderId(nextFolder)
                                    setPosition(
                                        tree.nodes.filter((n) => (n.folderId || '') === nextFolder && n.id !== node.id)
                                            .length,
                                    )
                                }}
                            />
                        )}
                        {!refresh && (node || folder) && (
                            <Combobox
                                label='Position'
                                value={Math.min(position, places - 1)}
                                options={Array.from({ length: places }, (_, i) => ({ value: i, label: String(i + 1) }))}
                                onChange={setPosition}
                            />
                        )}
                        {!refresh && node && (
                            <label>
                                Refresh interval (seconds)
                                <input
                                    name='refreshSeconds'
                                    type='text'
                                    inputMode='decimal'
                                    placeholder={`Auto (${formatRefreshInterval(MONITOR_REFRESH_DEFAULT_MS)})`}
                                    value={refreshSeconds}
                                    onChange={(event) =>
                                        setRefreshSeconds((previous) =>
                                            sanitizeRefreshSecondsInput(event.target.value, previous),
                                        )
                                    }
                                    onBlur={() =>
                                        setRefreshSeconds((previous) => normalizeRefreshSecondsOnBlur(previous))
                                    }
                                    autoComplete='off'
                                />
                                <small>0.01 to 60 seconds. Leave blank for Auto.</small>
                            </label>
                        )}
                        {error && (
                            <p className='inline-error' role='alert'>
                                {error}
                            </p>
                        )}
                        <button disabled={busy} className='primary-btn'>
                            {pending === 'save'
                                ? 'Saving…'
                                : pair
                                  ? 'Connect node'
                                  : refresh
                                    ? 'Save refresh rate'
                                    : !node && !folder
                                      ? 'Create folder'
                                      : 'Save changes'}
                        </button>
                    </form>
                    {!refresh && currentNode && <NodeUpdate node={currentNode} />}
                    {refresh && node?.refreshIntervalMs != null && (
                        <div className='sheet-danger'>
                            <button
                                type='button'
                                disabled={busy}
                                className='outline-btn w-full justify-center'
                                onClick={() => void resetRefresh()}
                            >
                                Reset to auto ({formatRefreshInterval(defaultRefreshMs)})
                            </button>
                        </div>
                    )}
                    {folder && (
                        <div className='sheet-danger'>
                            <button
                                type='button'
                                disabled={busy}
                                className='danger-btn'
                                onClick={() => void removeFolder()}
                            >
                                <LuTrash2 aria-hidden='true' />
                                {pending === 'delete' ? 'Deleting…' : 'Delete folder'}
                            </button>
                        </div>
                    )}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
