import { type CleanupAssessment, type CleanupResourceKind, type CleanupRiskReason } from '@fullstack-starter/shared'
import { dimensionLines, hintLabel, otherReasons } from './cleanup-risk'

/**
 * One reason of an assessment. A reason inferred from a name carries a label that says so, so it is not read as
 * a fact about the object.
 * @param reason The reason.
 * @param kind The kind of the object, which decides how a name hint is labelled.
 */
export function ReasonText({ reason, kind }: { reason: CleanupRiskReason; kind: CleanupResourceKind }) {
    const label = hintLabel(reason, kind)
    return (
        <>
            {label && <span className='italic'>{label}: </span>}
            {reason.text}
        </>
    )
}

/**
 * The expander behind a row: the reasons beyond the main one and the three dimensions of the assessment.
 * @param assessment The assessment of the object.
 * @param kind The kind of the object.
 */
export default function CleanupRiskDetails({
    assessment,
    kind,
}: {
    assessment: CleanupAssessment
    kind: CleanupResourceKind
}) {
    const others = otherReasons(assessment)
    return (
        <details className='mt-1 text-muted-foreground' data-testid='cleanup-risk-details'>
            <summary className='w-fit cursor-pointer hover:text-foreground'>Why this rating</summary>
            <div className='mt-1 grid gap-1.5 border-l border-[#33353e] pl-2.5'>
                {others.length > 0 && (
                    <ul className='list-disc pl-4'>
                        {others.map((reason, index) => (
                            <li key={`${reason.code}-${index}`}>
                                <ReasonText reason={reason} kind={kind} />
                            </li>
                        ))}
                    </ul>
                )}
                <dl className='grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5'>
                    {dimensionLines(assessment).map(({ label, text }) => (
                        <div key={label} className='contents'>
                            <dt>{label}</dt>
                            <dd className='text-foreground'>{text}</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </details>
    )
}
