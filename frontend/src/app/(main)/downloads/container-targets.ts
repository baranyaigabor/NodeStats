import type { EnrollmentTarget } from './EnrollmentPanel'
import { composeEnvFileLines, kubernetesLines } from './install-command'

/** Panel target that writes the private environment file of the Docker Compose service. */
export const composeTarget: EnrollmentTarget = {
    slot: 'compose',
    title: 'Enroll the Compose service',
    caption: 'Write nodestats.env',
    prompt: '$',
    platform: 'container',
    build: ({ server, token }) => composeEnvFileLines(server, token),
}

/** Panel target that stores the token in a Kubernetes Secret and installs the Helm chart. */
export const kubernetesTarget: EnrollmentTarget = {
    slot: 'kubernetes',
    title: 'Enroll the Kubernetes workload',
    caption: 'Create the Secret and install',
    prompt: '$',
    platform: 'container',
    build: ({ server, token }) => kubernetesLines(server, token),
}
