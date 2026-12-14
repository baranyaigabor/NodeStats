import {
    HARDWARE_SECTION_PAYLOADS,
    HostSectionsSchema,
    SAMPLE_SECTION_SCHEMAS,
    SectionMetaMapSchema,
    networkSectionsSchema,
    withSectionMeta,
} from '../../shared/dist/index.js'

const ENVELOPE_FIELDS = new Set(['node', 'status', 'sample'])
const MAX_REPORTED_PATHS = 5

/**
 * Collects the schemas of the optional section fields of a zod object shape.
 *
 * @param {import('zod').ZodObject} objectSchema an object schema whose fields are all optional sections
 * @returns {Record<string, import('zod').ZodType>} the unwrapped section schemas by section name
 */
function unwrapOptionalFields(objectSchema) {
    return Object.fromEntries(Object.entries(objectSchema.shape).map(([name, schema]) => [name, schema.unwrap()]))
}

/**
 * Builds the registry of every section schema the shared package defines.
 *
 * @returns {Record<string, import('zod').ZodType>} the schema of each section by section name
 */
export function sectionSchemas() {
    const hardware = Object.fromEntries(
        Object.entries(HARDWARE_SECTION_PAYLOADS).map(([name, schema]) => [name, withSectionMeta(schema)]),
    )
    return {
        ...SAMPLE_SECTION_SCHEMAS,
        ...hardware,
        ...unwrapOptionalFields(HostSectionsSchema),
        ...unwrapOptionalFields(networkSectionsSchema),
    }
}

/**
 * Lists the places where parsing changed a value. Parsing drops unknown fields and lets tolerant fields fall
 * back, so any difference means the agent sent something the shared schema does not describe exactly.
 *
 * @param {unknown} sent the payload as the agent sent it
 * @param {unknown} parsed the payload after the zod parse
 * @param {string} [path] the location of the value inside the payload
 * @returns {string[]} the paths whose value was dropped or replaced
 */
export function changedPaths(sent, parsed, path = '') {
    if (Array.isArray(sent)) {
        return changedArrayPaths(sent, parsed, path)
    }
    if (sent !== null && typeof sent === 'object') {
        return changedObjectPaths(sent, parsed, path)
    }
    return Object.is(sent, parsed) ? [] : [path || '(root)']
}

function changedArrayPaths(sent, parsed, path) {
    if (!Array.isArray(parsed) || parsed.length !== sent.length) {
        return [path || '(root)']
    }
    return sent.flatMap((item, index) => changedPaths(item, parsed[index], `${path}[${index}]`))
}

function changedObjectPaths(sent, parsed, path) {
    if (parsed === null || typeof parsed !== 'object') {
        return [path || '(root)']
    }
    return Object.entries(sent).flatMap(([key, value]) => {
        const location = path ? `${path}.${key}` : key
        return key in parsed ? changedPaths(value, parsed[key], location) : [location]
    })
}

/**
 * Tells which top-level fields of one local sample line are sections.
 *
 * @param {Record<string, unknown>} line one parsed line of the local agent output
 * @returns {string[]} the section names present on the line
 */
export function sectionNamesOf(line) {
    return Object.keys(line).filter((name) => !ENVELOPE_FIELDS.has(name))
}

function emptyReport() {
    return { samples: 0, statuses: {}, sources: {}, invalid: 0, changed: 0, changedExamples: [], issues: [] }
}

function recordSources(report, payload) {
    const sources = payload?.sources
    if (sources === null || typeof sources !== 'object') {
        return
    }
    for (const [name, source] of Object.entries(sources)) {
        const seen = (report.sources[name] ??= {})
        const status = typeof source?.status === 'string' ? source.status : 'none'
        seen[status] = (seen[status] ?? 0) + 1
    }
}

function recordStatus(report, payload) {
    const status = typeof payload?.status === 'string' ? payload.status : 'none'
    report.statuses[status] = (report.statuses[status] ?? 0) + 1
}

function recordChanges(report, sent, parsed) {
    const paths = changedPaths(sent, parsed)
    if (paths.length === 0) {
        return
    }
    report.changed += 1
    for (const path of paths) {
        if (report.changedExamples.length < MAX_REPORTED_PATHS && !report.changedExamples.includes(path)) {
            report.changedExamples.push(path)
        }
    }
}

function recordIssues(report, error) {
    report.invalid += 1
    for (const issue of error.issues) {
        const text = `${issue.path.join('.')}: ${issue.message}`
        if (report.issues.length < MAX_REPORTED_PATHS && !report.issues.includes(text)) {
            report.issues.push(text)
        }
    }
}

/**
 * Validates one section payload against its schema and records the outcome.
 *
 * @param {Record<string, import('zod').ZodType>} schemas the schema registry
 * @param {Record<string, ReturnType<typeof emptyReport>>} reports the reports collected so far by section name
 * @param {string} name the section name
 * @param {unknown} payload the section as the agent sent it
 */
function validateSection(schemas, reports, name, payload) {
    const report = (reports[name] ??= emptyReport())
    report.samples += 1
    recordStatus(report, payload)
    recordSources(report, payload)
    const schema = schemas[name]
    if (!schema) {
        report.unvalidated = true
        return
    }
    const result = schema.safeParse(payload)
    if (result.success) {
        recordChanges(report, payload, result.data)
    } else {
        recordIssues(report, result.error)
    }
}

/**
 * Validates the metadata map that lives inside the sample of one line.
 *
 * @param {Record<string, ReturnType<typeof emptyReport>>} reports the reports collected so far by section name
 * @param {unknown} sectionsMap the `sample.sections` value of the line
 */
function validateMetadataMap(reports, sectionsMap) {
    if (sectionsMap === undefined) {
        return
    }
    const report = (reports['sample.sections'] ??= emptyReport())
    report.samples += 1
    const result = SectionMetaMapSchema.safeParse(sectionsMap)
    if (!result.success || result.data === undefined) {
        report.invalid += 1
        return
    }
    recordChanges(report, sectionsMap, result.data)
}

/**
 * Validates every section of every line of a local agent run.
 *
 * @param {Array<Record<string, unknown>>} lines the parsed lines of the local agent output
 * @returns {Record<string, ReturnType<typeof emptyReport>>} one report per section name
 */
export function validateRun(lines) {
    const schemas = sectionSchemas()
    const reports = {}
    for (const line of lines) {
        for (const name of sectionNamesOf(line)) {
            validateSection(schemas, reports, name, line[name])
        }
        validateMetadataMap(reports, line.sample?.sections)
    }
    return reports
}
