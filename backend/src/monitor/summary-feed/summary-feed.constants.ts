/** Delay between two reads of the account state while at least one client listens. */
export const SUMMARY_FEED_POLL_MS = 2_000

/** A reading younger than this is reused for a client that connects, older ones are read again. */
export const SUMMARY_FEED_FRESH_MS = 1_000

/** Silence on the stream after which a comment frame keeps proxies and clients from closing it. */
export const SUMMARY_FEED_KEEPALIVE_MS = 15_000

/** Longest life of one stream. The client reconnects and receives a fresh snapshot, which also revalidates its session. */
export const SUMMARY_FEED_MAX_LIFETIME_MS = 5 * 60_000

/** How long a client may refuse data before the server closes the stream instead of buffering for it. */
export const SUMMARY_FEED_STALL_MS = 10_000

/** Streams one account may keep open at the same time. */
export const SUMMARY_FEED_ACCOUNT_LIMIT = 4

/** Streams one process keeps open at the same time. */
export const SUMMARY_FEED_TOTAL_LIMIT = 500

/** Failed reads in a row after which the streams of an account end with `unavailable`. */
export const SUMMARY_FEED_FAILURE_LIMIT = 5

/** Reconnect delay the stream suggests to the browser, in milliseconds. */
export const SUMMARY_FEED_RETRY_MS = 3_000
