/**
 * The list of panel modules of the host detail. A package adds exactly one line here, for example
 * `export * as memory from '../memory/memory-panel'`, where the module exports its panel declarations made
 * with `definePanel`. The registry collects every declaration the modules export. The order of the lines does
 * not matter, because panels sort by navigation group, `order` and `id`. See `registry.ts` and
 * `docs/spec/frontend-panels.md`.
 * @module
 */
export * as network from '../network/network-panels'
export * as uptime from '../uptime/uptime-panels'
export * as drift from '../drift/drift-panels'
export * as serviceMap from '../service-map/service-map-panels'
export * as workloadDeep from '../workload-deep/workload-deep-panels'
export * as memory from '../memory/memory-panel'
export * as hardware from '../hardware/hardware-panels'
export * as osLimits from '../os-limits/os-limits-panels'
export * as benchmark from '../benchmark/benchmark-panel'
export * as cleanup from '../cleanup/cleanup-panel'
export * as processWatch from '../process-watch/process-watch-panel'
export * as logs from '../logs/logs-panel'
export * as health from '../health/health-panels'
