/** One page of accounts and the cursor from which the next page continues. */
export type AccountPage = { accounts: string[]; cursor: string }

/**
 * Pages through the accounts a periodic worker has to evaluate. A full page keeps the cursor behind its last account, so
 * the next pass continues there, and the pass after the last page starts again from the beginning.
 * @param fetchAfter Loads at most `pageSize` account ids that sort after the given id, in ascending order.
 * @param cursor Last account of the previous page, empty to start from the beginning.
 * @param pageSize Most accounts of one page.
 */
export async function nextAccountPage(
    fetchAfter: (after: string) => Promise<string[]>,
    cursor: string,
    pageSize: number,
): Promise<AccountPage> {
    const continued = await fetchAfter(cursor)
    const accounts = continued.length ? continued : await fetchAfter('')
    return { accounts, cursor: accounts.length === pageSize ? (accounts[accounts.length - 1] ?? '') : '' }
}
