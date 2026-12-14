/**
 * Builds one entry of `uptimeChecks.checks[]` in the shape the agent sends (`docs/spec/sections/network.md`) from the
 * plain facts a test cares about.
 *
 * @param {object} facts The facts of the check.
 * @param {boolean} [facts.up] Whether the agent judges the check as up, `true` by default.
 * @param {string} [facts.tlsError] Certificate validation failure reported in `tls.error`.
 * @param {string} [facts.certNotAfter] Certificate expiry reported in `tls.notAfter`.
 * @param {string} [facts.failure] Text of the last failure reported in `error`.
 * @returns {object} The wire entry. Every other fact is passed through under its own name.
 */
export function wireCheck({ up = true, tlsError, certNotAfter, failure, ...rest }) {
    const tls = {
        ...(tlsError === undefined ? {} : { error: tlsError }),
        ...(certNotAfter === undefined ? {} : { notAfter: certNotAfter }),
    }
    return {
        ...rest,
        state: up ? 'up' : 'down',
        lastProbeOk: up,
        ...(failure === undefined ? {} : { error: failure }),
        ...(Object.keys(tls).length === 0 ? {} : { tls }),
    }
}
