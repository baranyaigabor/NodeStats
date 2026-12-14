const origin = 'http://nodestats.invalid'

/**
 * Tells whether a path that carries an `account` query belongs to the signed-in account. Links opened from the tray
 * add the account so a click never lands on a node of another login.
 *
 * @param path Path with an optional query, as delivered by the desktop shell.
 * @param account Id of the signed-in account, if any.
 * @returns The path without the account marker to follow, or a rejection when the account differs.
 */
export function resolveNodeLink(
    path: string,
    account: string | undefined,
): { action: 'follow'; path: string } | { action: 'reject' } {
    const url = new URL(path, origin)
    const owner = url.searchParams.get('account')
    if (owner === null) return { action: 'follow', path }
    if (owner !== account) return { action: 'reject' }
    url.searchParams.delete('account')
    return { action: 'follow', path: url.pathname + url.search + url.hash }
}
