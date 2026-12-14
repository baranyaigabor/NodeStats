import type { MemorySubject } from '@fullstack-starter/shared'

/** A series that has not been recorded for this long may be given up for a new one when the node is full. */
export const MEMORY_SUBJECT_STALE_SECONDS = 3600

/** A series a node already stores, as it ranks against newcomers. */
export type StoredSubject = {
    id: string
    kind: MemorySubject['kind']
    /** When the series was last recorded, epoch milliseconds. */
    updatedAt: number
    /** Whether it was not recorded for {@link MEMORY_SUBJECT_STALE_SECONDS}. */
    stale: boolean
    /** Latest stored reading in bytes. */
    usage: number
    /** How far the stored points rose from the first to the latest, never negative. */
    growth: number
}

/** A series of the sample that is being recorded. */
export type IncomingSubject = {
    id: string
    kind: MemorySubject['kind']
    /** Memory in use now, in bytes. */
    usage: number
}

/** Which new series a full node takes and which stored series it gives up for them. */
export type SubjectAdmission = { admitted: string[]; evicted: string[] }

type Ranked = { id: string; priority: number; usage: number; growth: number }

/** Watched processes are chosen by the user, so a workload never takes the place of one for its size alone. */
const PRIORITY: Record<MemorySubject['kind'], number> = { process: 1, workload: 0 }

function rankOf(subject: { id: string; kind: MemorySubject['kind']; usage: number }, growth: number): Ranked {
    return { id: subject.id, priority: PRIORITY[subject.kind], usage: subject.usage, growth }
}

function compare(a: Ranked, b: Ranked): number {
    return (
        a.priority - b.priority || a.usage - b.usage || a.growth - b.growth || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
}

function outranks(newcomer: Ranked, stored: Ranked): boolean {
    return (
        newcomer.priority > stored.priority ||
        (newcomer.priority === stored.priority &&
            (newcomer.usage > stored.usage || (newcomer.usage === stored.usage && newcomer.growth > stored.growth)))
    )
}

/**
 * Decides which new series a node records when it can hold only `cap` series. Series the node already stores are
 * always kept recording. A new series takes free room first; when the node is full it replaces the series that was
 * not recorded for the longest time and not for over an hour, and only when there is none it replaces the stored
 * series with the least memory in use if the newcomer uses more (growth of the stored series breaks a tie, a
 * newcomer has no history). Newcomers are served largest first, so arrival order decides nothing.
 * @param input.stored Series the node stores.
 * @param input.incoming Series of the sample, stored or new.
 * @param input.cap Most series the node keeps.
 */
export function planSubjectAdmission(input: {
    stored: readonly StoredSubject[]
    incoming: readonly IncomingSubject[]
    cap: number
}): SubjectAdmission {
    const storedIds = new Set(input.stored.map(({ id }) => id))
    const current = new Map(input.incoming.map((subject) => [subject.id, subject]))
    const newcomers = [...current.values()]
        .filter(({ id }) => !storedIds.has(id))
        .map((subject) => rankOf(subject, 0))
        .sort((a, b) => compare(b, a))
    const idle = input.stored
        .filter(({ stale, id }) => stale && !current.has(id))
        .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1))
    const idleIds = new Set(idle.map(({ id }) => id))
    const contenders = input.stored
        .filter(({ id }) => !idleIds.has(id))
        .map((subject) =>
            rankOf({ ...subject, usage: current.get(subject.id)?.usage ?? subject.usage }, subject.growth),
        )
        .sort(compare)
    const plan: SubjectAdmission = { admitted: [], evicted: [] }
    let room = Math.max(0, input.cap - input.stored.length)
    for (const newcomer of newcomers) {
        if (room > 0) {
            room -= 1
        } else if (idle.length > 0) {
            plan.evicted.push((idle.shift() as StoredSubject).id)
        } else if (contenders.length > 0 && outranks(newcomer, contenders[0])) {
            plan.evicted.push((contenders.shift() as Ranked).id)
        } else {
            break
        }
        plan.admitted.push(newcomer.id)
    }
    return plan
}
