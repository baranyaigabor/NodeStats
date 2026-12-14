import {
    EnrollmentCreatedSchema,
    EnrollmentListSchema,
    type Enrollment,
    type EnrollmentCreate,
    type EnrollmentCreated,
} from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { createNodeEnrollment, listNodeEnrollments, revokeNodeEnrollment } from '@/lib/api/generated/client'

/** Creates a one-time enrollment. The returned token is the only time it is ever visible. */
export async function createEnrollment(input: EnrollmentCreate): Promise<EnrollmentCreated> {
    return parseApiResponse(await createNodeEnrollment(input), EnrollmentCreatedSchema)
}

/** Lists the enrollments of the signed-in account that can still be redeemed. */
export async function fetchPendingEnrollments(): Promise<Enrollment[]> {
    return parseApiResponse(await listNodeEnrollments(), EnrollmentListSchema).enrollments
}

/** Revokes a pending enrollment so its token can no longer be redeemed. */
export async function revokeEnrollment(id: string): Promise<void> {
    await revokeNodeEnrollment(id)
}
