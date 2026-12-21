import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import { InsightNotice, InsightPill } from '../insights/InsightParts'
import { formatDateTime, formatSeconds, formatSince } from '../insights/insight-format'
import { judgeFreshness } from './deep-model'
import type { FreshnessImage, ImageFreshnessReading, WorkloadImageRef } from './deep-sections'

function ImageRow({ image, nowMs }: { image: FreshnessImage; nowMs: number }) {
    const view = judgeFreshness(image)
    return (
        <li>
            <InsightPill tone={view.tone} title={view.detail}>
                {view.label}
            </InsightPill>
            <b className='insight-mono'>{image.reference}</b>
            <span className='insight-muted'>{view.tone === 'muted' ? view.detail : undefined}</span>
            <span className='insight-count' title={formatDateTime(image.checkedAt)}>
                {image.checkedAt ? `checked ${formatSince(image.checkedAt, nowMs)}` : 'not checked'}
            </span>
        </li>
    )
}

/**
 * Registry freshness of the images of the workload. The check is opt-in: while it is off no registry was asked, and an
 * image whose registry digest is not known is unknown, never up to date.
 * @param props.reading The `imageFreshness` reading, `undefined` when the agent does not report the section.
 * @param props.images Results of the images this workload runs.
 * @param props.mapped What the workload inventory names for this workload: `undefined` when it is not reported, an empty
 * list when it names no image for the workload.
 * @param props.nowMs Time of this render.
 * @param props.local Whether the workload runs on the local desktop machine, whose agent has settings in the app.
 */
export default function DeepImages({
    reading,
    images,
    mapped,
    nowMs,
    local,
}: {
    reading: ImageFreshnessReading | undefined
    images: readonly FreshnessImage[]
    mapped: readonly WorkloadImageRef[] | undefined
    nowMs: number
    local: boolean
}) {
    if (reading === undefined) {
        return (
            <InsightNotice tone='info' title='Registry freshness is not reported'>
                This agent does not report whether the running images are current. Nothing here means unknown.
            </InsightNotice>
        )
    }
    if (reading.enabled === false) {
        return (
            <InsightNotice tone='info' title='Registry check is off'>
                The agent never asks a registry unless <code>registry_check.enabled</code> is set in its{' '}
                <code>config.toml</code>. Freshness is unknown until then.
                {local && (
                    <>
                        {' '}
                        <AgentSettingsLink group='image-freshness' />
                    </>
                )}
            </InsightNotice>
        )
    }
    if (mapped === undefined || mapped.length === 0) {
        return (
            <InsightNotice tone='info' title='Images of this workload are not known'>
                {mapped === undefined
                    ? 'The workload inventory is not reported, so no registry result can be tied to this workload.'
                    : 'The workload inventory does not name an image for this workload, so no registry result can be tied to it.'}
            </InsightNotice>
        )
    }
    if (images.length === 0) {
        return (
            <InsightNotice tone='info' title='No registry result for its images yet'>
                The registry check covers a limited number of images per round
                {reading.intervalSeconds ? ` and runs every ${formatSeconds(reading.intervalSeconds)}` : ''}.
            </InsightNotice>
        )
    }
    return (
        <ul className='deep-images'>
            {images.map((image) => (
                <ImageRow key={image.reference} image={image} nowMs={nowMs} />
            ))}
        </ul>
    )
}
