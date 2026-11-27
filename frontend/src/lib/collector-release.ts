export const collectorRelease = '0.2.4-42a02e483732'
export const publishedCliVersion =
    process.env.NEXT_PUBLIC_NODESTATS_DOWNLOADS === 'true' ? process.env.NEXT_PUBLIC_NODESTATS_CLI_VERSION : undefined
export const collectorVersion = publishedCliVersion || collectorRelease.split('-')[0]
