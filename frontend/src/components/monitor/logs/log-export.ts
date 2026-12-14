/**
 * Plain text export of the lines in view: the text for the clipboard and the file, and the actions that deliver it.
 * @module
 */
import type { LogEntry } from './log-entries'
import { LOG_EXPORT_MAX_LINES } from './log-limits'
import { entryText } from './log-messages'

const FILE_NAME_MAX_CHARS = 48

/**
 * Formats entries as text, one per line, newest last. The most recent entries are kept when there are more than
 * the export limit.
 * @param entries The entries in view.
 * @param limit Most entries to include.
 */
export function formatEntries(entries: readonly LogEntry[], limit = LOG_EXPORT_MAX_LINES): string {
    const kept = entries.length > limit ? entries.slice(entries.length - limit) : entries
    return kept.map(entryText).join('\n')
}

/**
 * Builds the name of the export file.
 * @param workloadName Name of the workload, reduced to letters, digits and dashes.
 * @param at Time of the export.
 */
export function exportFileName(workloadName: string, at: Date): string {
    const slug = workloadName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, FILE_NAME_MAX_CHARS)
    const stamp = at.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
    return `logs-${slug || 'workload'}-${stamp}.txt`
}

/**
 * Copies text to the clipboard.
 * @param text The text.
 * @returns Whether the browser accepted it.
 */
export async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text)
        return true
    } catch {
        return false
    }
}

/**
 * Offers text as a file download.
 * @param fileName Name of the file.
 * @param text Content of the file.
 */
export function downloadText(fileName: string, text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.rel = 'noopener'
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
}
