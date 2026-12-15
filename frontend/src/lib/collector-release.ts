/**
 * Release of the agent files the downloads page offers in the manual release mode, written
 * `<version>-<revision>`. The revision is the first 12 characters of the commit the files were built from, and
 * every file and the checksum list of the release carry it in their names.
 */
export const collectorRelease = '0.3.0-4289ce7d54ec'

/**
 * Version of the desktop installers the downloads page offers in the manual release mode. Every installer and
 * the checksum list of the release carry it in their names.
 */
export const desktopRelease = '0.3.1'

/** Version of the agent published as a release, set when the site is built for published downloads. */
export const publishedCliVersion =
    process.env.NEXT_PUBLIC_NODESTATS_DOWNLOADS === 'true' ? process.env.NEXT_PUBLIC_NODESTATS_CLI_VERSION : undefined

/** Version of the agent shown on the downloads page. */
export const collectorVersion = publishedCliVersion || collectorRelease.split('-')[0]
