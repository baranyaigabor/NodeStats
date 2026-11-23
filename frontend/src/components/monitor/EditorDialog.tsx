'use client'
import { Dialog } from 'radix-ui'
import { useState, type SubmitEvent } from 'react'
import { LuCheck, LuClipboard, LuFolder, LuLink, LuPencil, LuX } from 'react-icons/lu'
import { monitor, type Tree } from './data'
import type { Editor } from './Sidebar'

export default function EditorDialog({
    editor,
    tree,
    close,
    done,
}: {
    editor: Editor
    tree: Tree
    close: () => void
    done: (id?: string) => Promise<void>
}) {
    const node = editor.kind === 'node' ? editor.node : undefined
    const folder = editor.kind === 'folder' ? editor.folder : undefined
    const [folderId, setFolderId] = useState(node?.folderId || '')
    const [position, setPosition] = useState(node?.position ?? folder?.position ?? 0)
    const [busy, setBusy] = useState(false),
        [error, setError] = useState(''),
        [copied, setCopied] = useState(false)
    const pair = editor.kind === 'pair'
    const title = pair ? 'Connect node' : node ? 'Manage node' : folder ? 'Manage folder' : 'New folder'
    const isWindows = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)
    const command = isWindows
        ? 'cargo run --manifest-path client/Cargo.toml -- run --server ' + window.location.origin
        : './connect.sh'
    const places = node
        ? tree.nodes.filter((n) => n.id !== node.id && (n.folderId || '') === folderId).length + 1
        : tree.folders.length
    async function save(e: SubmitEvent<HTMLFormElement>) {
        e.preventDefault()
        setBusy(true)
        setError('')
        const values = new FormData(e.currentTarget)
        try {
            let id: string | undefined
            if (pair) {
                const code = String(values.get('code')).toUpperCase().replace(/[\s-]/g, '')
                id = (await monitor<{ nodeId: string }>('/pair/approve', 'POST', { code })).nodeId
            } else {
                const name = String(values.get('name')).trim()
                if (!name) throw new Error('Enter a name.')
                if (node) await monitor('/nodes/' + node.id, 'PATCH', { name, folderId: folderId || null, position })
                else if (folder) await monitor('/folders/' + folder.id, 'PATCH', { name, position })
                else await monitor('/folders', 'POST', { name })
            }
            await done(id)
            close()
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save.')
            setBusy(false)
        }
    }
    return (
        <Dialog.Root
            open
            onOpenChange={(v) => {
                if (!v && !busy) close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content className='sheet' aria-describedby={pair ? 'pair-help' : undefined}>
                    <div className='sheet-head'>
                        <span className='sheet-icon'>{pair ? <LuLink /> : node ? <LuPencil /> : <LuFolder />}</span>
                        <Dialog.Close asChild>
                            <button className='icon-btn' disabled={busy} aria-label='Close'>
                                <LuX />
                            </button>
                        </Dialog.Close>
                    </div>
                    <Dialog.Title>{title}</Dialog.Title>
                    {pair && (
                        <>
                            <Dialog.Description id='pair-help'>
                                Run the client from the NodeStats project directory on the machine you want to monitor.
                            </Dialog.Description>
                            <div className='command'>
                                <code>{command}</code>
                                <button
                                    type='button'
                                    className='icon-btn'
                                    aria-label='Copy client command'
                                    onClick={async () => {
                                        try {
                                            await navigator.clipboard.writeText(command)
                                            setCopied(true)
                                        } catch {
                                            setError('Select and copy the command above.')
                                        }
                                    }}
                                >
                                    {copied ? <LuCheck /> : <LuClipboard />}
                                </button>
                            </div>
                        </>
                    )}
                    <form onSubmit={save}>
                        {pair ? (
                            <label>
                                Pairing code
                                <input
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
                        ) : (
                            <label>
                                {node ? 'Node name' : 'Folder name'}
                                <input
                                    name='name'
                                    defaultValue={node?.name || folder?.name}
                                    required
                                    maxLength={160}
                                    autoComplete='off'
                                />
                            </label>
                        )}
                        {node && (
                            <label>
                                Folder
                                <select
                                    value={folderId}
                                    onChange={(e) => {
                                        setFolderId(e.target.value)
                                        setPosition(
                                            tree.nodes.filter(
                                                (n) => (n.folderId || '') === e.target.value && n.id !== node.id,
                                            ).length,
                                        )
                                    }}
                                >
                                    <option value=''>Ungrouped</option>
                                    {tree.folders.map((f) => (
                                        <option key={f.id} value={f.id}>
                                            {f.name}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                        {(node || folder) && (
                            <label>
                                Position
                                <select
                                    value={Math.min(position, places - 1)}
                                    onChange={(e) => setPosition(Number(e.target.value))}
                                >
                                    {Array.from({ length: places }, (_, i) => (
                                        <option key={i} value={i}>
                                            {i + 1}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                        {error && (
                            <p className='inline-error' role='alert'>
                                {error}
                            </p>
                        )}
                        <button disabled={busy} className='primary-btn'>
                            {busy
                                ? 'Saving…'
                                : pair
                                  ? 'Connect node'
                                  : !node && !folder
                                    ? 'Create folder'
                                    : 'Save changes'}
                        </button>
                    </form>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
