'use client'

import { useMemo, type ReactNode } from 'react'
import type { SectionPanelProps } from '../sections/section-types'
import { InsightFacts, InsightNotice, SourceStatusNotice } from '../insights/InsightParts'
import type { SectionStatus } from '@fullstack-starter/shared'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import DeepClaims from './DeepClaims'
import DeepContainers from './DeepContainers'
import DeepImages from './DeepImages'
import type { WorkloadTarget } from '../workload-hierarchy'
import { claimsOf, containersOf, freshnessOf, generationsOf, imageRefsOf } from './deep-model'
import { readImageFreshness, readWorkloadDeep, readWorkloadImages, type WorkloadDeepReading } from './deep-sections'
import { summarizeDeep } from './deep-summary'
import { engineNotes } from './engine-notes'
import { useRecreatedContainers } from './use-recreated'
import './workload-deep.css'

function statusOf(section: NodeSection): SectionStatus {
    return section.freshness === 'current' ? 'ok' : section.freshness
}

function ReadingNotices({ reading, kind }: { reading: WorkloadDeepReading; kind: WorkloadTarget['kind'] }) {
    return (
        <>
            {engineNotes(reading, kind).map((note) => (
                <InsightNotice key={note.title} tone={note.tone} title={note.title}>
                    {note.detail}
                </InsightNotice>
            ))}
            {reading.complete === false && (
                <InsightNotice tone='warn' title='The report is incomplete'>
                    An engine could not be read or a list was cut. A container or claim that is not listed is not proved
                    gone.
                </InsightNotice>
            )}
            {reading.skipped > 0 && (
                <InsightNotice tone='warn' title={`${reading.skipped} records could not be read`}>
                    They were left out. The rest of the report is shown as it is.
                </InsightNotice>
            )}
        </>
    )
}

function Block({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className='insight-stack'>
            <h3 className='insight-subtitle'>{title}</h3>
            {children}
        </section>
    )
}

/**
 * Deep detail of the selected workload: how its containers ended and what they wait for now, which ones were
 * recreated, how full its persistent volume claims are where that was measured, and whether its images are current
 * in their registry when that opt-in check is on.
 */
export default function WorkloadDeepPanel({ sections, nowMs, workload, local }: SectionPanelProps) {
    const deepSection = sections.workloadDeep
    const reading = useMemo(() => readWorkloadDeep(deepSection), [deepSection])
    const freshness = useMemo(() => readImageFreshness(sections.imageFreshness), [sections.imageFreshness])
    const imageRefs = useMemo(() => readWorkloadImages(sections.workloadInventory), [sections.workloadInventory])
    const containers = useMemo(
        () => (workload && reading ? containersOf(workload, reading.containers) : []),
        [workload, reading],
    )
    const claims = useMemo(
        () => (workload && reading ? claimsOf(workload, containers, reading.claims) : []),
        [workload, reading, containers],
    )
    const generations = useMemo(() => generationsOf(containers), [containers])
    const recreated = useRecreatedContainers(reading?.containers ?? [])
    const mappedImages = useMemo(
        () => (workload && imageRefs ? imageRefsOf(workload, containers, imageRefs) : undefined),
        [workload, containers, imageRefs],
    )
    const images = useMemo(
        () => (freshness && mappedImages ? freshnessOf(mappedImages, freshness) : []),
        [freshness, mappedImages],
    )
    if (workload === undefined) {
        return <InsightNotice tone='info' title='Select a workload to see its deep detail' />
    }
    const summary = summarizeDeep(containers, claims)
    return (
        <div className='insight-stack deep-panel'>
            {reading === undefined && deepSection && (
                <SourceStatusNotice status={statusOf(deepSection)} subject='Container exits and volume usage' />
            )}
            {reading && <ReadingNotices reading={reading} kind={workload.kind} />}
            {reading && (
                <InsightFacts
                    facts={[
                        { label: 'Containers', value: summary.containers },
                        { label: 'Out of memory', value: summary.oomKilled },
                        { label: 'Crash loop', value: summary.crashLoop },
                        { label: 'Image not pulled', value: summary.imagePull },
                        { label: 'Waiting', value: summary.waiting },
                        { label: 'Restarted', value: summary.restarted },
                        { label: 'Claims', value: summary.claims },
                    ]}
                />
            )}
            {reading && containers.length === 0 && (
                <InsightNotice tone='info' title='No container of this workload in the report'>
                    {reading.complete === false
                        ? 'The report is incomplete, so this does not prove there is none.'
                        : 'The agent did not list a container for this workload.'}
                </InsightNotice>
            )}
            {containers.length > 0 && (
                <Block title='Containers'>
                    <DeepContainers
                        containers={containers}
                        generations={generations}
                        recreated={recreated}
                        nowMs={nowMs}
                    />
                </Block>
            )}
            {claims.length > 0 && (
                <Block title='Persistent volume claims'>
                    <DeepClaims claims={claims} />
                </Block>
            )}
            <Block title='Image freshness'>
                <DeepImages
                    reading={freshness}
                    images={images}
                    mapped={mappedImages}
                    nowMs={nowMs}
                    local={local === true}
                />
            </Block>
        </div>
    )
}
