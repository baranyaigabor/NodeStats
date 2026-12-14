/**
 * Limits of the log viewer. Every buffer, list and running time of the viewer is bounded by one of these values,
 * so a chatty workload or a hostile pattern can never grow memory or block the page.
 * @module
 */

/** Most entries (lines and skipped markers) the viewer keeps. The oldest entries leave first. */
export const LOG_BUFFER_MAX_ENTRIES = 5_000

/** Most entries held back while the view is paused. Older held entries are replaced by a skipped marker. */
export const LOG_PAUSED_MAX_ENTRIES = 2_000

/** Longest line the viewer shows and exports, in characters. */
export const LOG_DISPLAY_MAX_CHARS = 4_096

/** Height of one row of the virtual list in pixels. */
export const LOG_ROW_HEIGHT_PX = 20

/** Rows rendered above and below the visible rows. */
export const LOG_ROW_OVERSCAN = 12

/** Distance from the bottom in pixels that still counts as following the tail. */
export const LOG_FOLLOW_THRESHOLD_PX = 24

/** Longest filter text in characters. */
export const LOG_FILTER_MAX_CHARS = 200

/** Largest compiled pattern in instructions. A larger pattern is rejected as too complex. */
export const LOG_FILTER_MAX_INSTRUCTIONS = 400

/** Largest repeat count of a bounded quantifier such as `a{40}`. */
export const LOG_FILTER_MAX_REPEAT = 100

/** Deepest nesting of groups in a pattern. */
export const LOG_FILTER_MAX_DEPTH = 16

/** Time in milliseconds one slice of filter work may take before the page gets control back. */
export const LOG_FILTER_SLICE_MS = 8

/** Most distinct sources the viewer lists for the source filter. */
export const LOG_MAX_SOURCES = 32

/** Delay in milliseconds before the view is refreshed after new lines arrived. */
export const LOG_RENDER_INTERVAL_MS = 100

/** Most lines one copy or export contains. */
export const LOG_EXPORT_MAX_LINES = LOG_BUFFER_MAX_ENTRIES

/** Reconnect attempts after a lost connection before the viewer gives up and offers a retry. */
export const LOG_RECONNECT_MAX_ATTEMPTS = 6

/** Reconnects one stream may use up in total, however well each one went. */
export const LOG_RECONNECT_TOTAL_MAX = 100

/** Longest delay between two reconnect attempts in milliseconds. */
export const LOG_RECONNECT_MAX_DELAY_MS = 30_000

/** Reconnect delay in milliseconds when the server gives no hint. */
export const LOG_RECONNECT_DEFAULT_DELAY_MS = 3_000

/** Silence in milliseconds after which the connection counts as lost. The server sends a keep alive every 15 s. */
export const LOG_SILENCE_TIMEOUT_MS = 45_000

/** Largest amount of unfinished event text the parser keeps in characters. */
export const LOG_EVENT_MAX_PENDING_CHARS = 1_048_576

/** Longest error body the viewer reads from a refused request in characters. */
export const LOG_REFUSAL_MAX_CHARS = 4_096

/** Windows in seconds the viewer offers. The server may allow less. */
export const LOG_WINDOW_CHOICES_SECONDS = [60, 300, 900] as const

/** Window in seconds the viewer asks for by default. */
export const LOG_DEFAULT_WINDOW_SECONDS = 300
