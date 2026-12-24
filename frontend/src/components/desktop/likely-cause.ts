/**
 * Default of the "Include likely cause" switch for a channel that has no stored setting yet: on for email, off for every
 * other channel until the user turns it on. The backend applies the same default when a channel is created.
 * @param channel Channel identifier.
 */
export function defaultIncludeLikelyCause(channel: string): boolean {
    return channel === 'email'
}

/** Privacy note shown under the switch. Process alert rules always name the process they watch. */
export const likelyCausePrivacyNote =
    'Top processes and recent changes are added to alerts on this channel. Process and container names are sent only while this is on. Process alert rules always name the process they watch.'
