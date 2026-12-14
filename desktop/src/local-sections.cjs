const sectionNamePattern = /^[a-z][A-Za-z0-9]{0,31}$/
const maxSections = 64
const maxSectionBytes = 262_144
const maxTotalBytes = 2_097_152
const lineFields = new Set(['sample', 'metalFps', 'node', 'status', 'id', 'processes'])

/**
 * Whether a value can be the body of a section: a plain object, never an array or a scalar.
 *
 * @param {unknown} value The value of a field of a collector line.
 * @returns {boolean} `true` when the value is an object that is not an array.
 */
function isSectionBody(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Keeps the latest value of every section the local collector reports next to its samples.
 *
 * The collector writes a section only on the lines where it is due, flattened beside the `sample` field, so the
 * shell has to remember the last value of each section to hand all of them to the app at any time. The fields of
 * the line protocol itself (`sample`, `metalFps`, `node`, `status`, `id`, `processes`) are never sections. The store is
 * bounded the way the server bounds a sample: a section name is a short camel case word, a section is at most
 * 256 KiB, a machine reports at most 64 sections and the whole store stays under 2 MiB. A field that breaks a
 * bound is ignored and the previous value of that section is kept.
 *
 * @returns {{
 *   accept: (event: object) => void,
 *   snapshot: () => Record<string, object> | undefined,
 *   clear: () => void,
 * }} The store controls.
 */
function createLocalSections() {
    const sections = new Map()
    let totalBytes = 0

    /**
     * Stores one section when it fits every bound of the store.
     *
     * @param {string} name Name of the section.
     * @param {object} body Latest value of the section.
     */
    function keep(name, body) {
        const size = Buffer.byteLength(JSON.stringify(body))
        if (size > maxSectionBytes) return
        const previous = sections.get(name)
        if (!previous && sections.size >= maxSections) return
        const nextTotal = totalBytes - (previous?.size ?? 0) + size
        if (nextTotal > maxTotalBytes) return
        sections.set(name, { body, size })
        totalBytes = nextTotal
    }

    return {
        /**
         * Remembers every section found on one line of the collector.
         *
         * @param {object} event One parsed line of the collector, with the sections beside its `sample`.
         */
        accept(event) {
            for (const [name, body] of Object.entries(event)) {
                if (lineFields.has(name) || !sectionNamePattern.test(name) || !isSectionBody(body)) continue
                keep(name, body)
            }
        },
        /**
         * Hands out the latest value of every section.
         *
         * @returns {Record<string, object> | undefined} The sections by name, or `undefined` while none was reported.
         */
        snapshot() {
            if (sections.size === 0) return undefined
            return Object.fromEntries(Array.from(sections, ([name, { body }]) => [name, body]))
        },
        /** Forgets every section, because they describe a collector that no longer runs. */
        clear() {
            sections.clear()
            totalBytes = 0
        },
    }
}

module.exports = { createLocalSections }
