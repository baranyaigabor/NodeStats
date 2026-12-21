# Frontend panels

How a telemetry view plugs into the host detail of the workspace. A package that reports a section (memory
breakdown, I/O queue, GPU, power, limits, services, ...) adds **one panel module and one line**. It does not edit
`Dashboard.tsx`, the registry or any shared component.

Code: `frontend/src/components/monitor/sections/` (registry, host, status components) and
`frontend/src/lib/monitor/sections/` (data layer and hooks). The agent side of a section is in
[`contracts.md`](contracts.md) and [`sections/host.md`](sections/host.md).

## Add a panel in three steps

1. **Component.** A module with a default export that takes `SectionPanelProps`. It only draws data. The frame
   around it draws the title, the status of the sections, the loading skeleton and every empty state, and the
   component is mounted only while at least one declared section has a value.

    ```tsx
    export default function MemoryBreakdownPanel({ sections }: SectionPanelProps) {
        const memory = parseSectionPayload(sections.memoryBreakdown, MemoryBreakdownSchema)
        return <MemoryBreakdown value={memory} />
    }
    ```

2. **Declaration.** In its own module, next to the component, with `definePanel`. Export the declaration.

    ```ts
    export const memoryBreakdownPanel = definePanel({
        id: 'memory-breakdown',
        title: 'Memory breakdown',
        group: 'memory',
        placement: 'node',
        sectionNames: ['memoryBreakdown'],
        component: () => import('./MemoryBreakdownPanel'),
    })
    ```

3. **One line** in `frontend/src/components/monitor/sections/panels.ts`:

    ```ts
    export * as memory from '../memory/memory-panel'
    ```

The registry collects every declaration the listed modules export. The order of the lines in `panels.ts` never
matters, and a module may export helpers next to its panels. A declaration that breaks the rules below throws a
`PanelRegistrationError` when the registry is built, and the unit test of the real registry fails before release.

## Declaration

| Field                | Meaning                                                                                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                 | Kebab case, `^[a-z][a-z0-9-]{0,47}$`, unique. It also names the tab of a `view` panel.                                                                                                                                     |
| `title`              | Heading of the panel and label of a view tab.                                                                                                                                                                              |
| `group`              | Navigation group (`cpu`, `gpu`, `memory`, `network`, `power`, `temperature`, `storage`, `system`). It orders the panels.                                                                                                   |
| `placement`          | Where the panel is shown, see below.                                                                                                                                                                                       |
| `sectionNames`       | One to eight camel case section names the panel reads. The panel receives every one of them, a section the host never reported reads as `unknown`.                                                                         |
| `order`              | Sort key inside the group, lower first. Defaults to 100.                                                                                                                                                                   |
| `requiresCapability` | Optional control capability (`processKill`, `dockerControl`, `kubernetesControl`, `logRead`, `benchmark`, `updater`, `cleanup`). Gating is described below.                                                                |
| `requiresServer`     | Optional. A panel that works through the server API of a paired node sets it. The local desktop machine is not such a node, so its frame says "Requires a connected server and a paired agent." and the panel never loads. |
| `keywords`           | Optional extra search terms of the palette entry that jumps to the panel. They never render.                                                                                                                               |
| `appliesTo`          | Optional check on `{ platform, sections }`. A panel for hardware many hosts lack stays out of the page while it returns `false`.                                                                                           |
| `component`          | Lazy loader, `() => import('./Panel')`. The code is fetched only once the panel has data.                                                                                                                                  |

Panels sort by group, then `order`, then `id`.

## Placements

| Placement  | Where                                                                                              | Hook in `Dashboard.tsx`                                                      |
| ---------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `node`     | The overview of the node, below the CPU cores section, in the existing container.                  | `<SectionPanels placement='node' />`                                         |
| `workload` | The detail of a selected workload, below its charts. `props.workload` is the selected workload.    | `<SectionPanels placement='workload' />`                                     |
| `view`     | A dedicated top level view. It adds a tab to the host navigation and the URL `?view=section:<id>`. | `<SectionViewTabs />` in the navigation, `<SectionViewPanel />` for the body |

The hook in `Dashboard.tsx` is the only edit outside the section folders (about 16 added lines, existing
container classes). While no panel is registered for a placement, the host renders nothing, reads nothing and
reserves no space: no wrapper, no spacer, no tab and no request for the section list.

The local desktop node has no section API. Its sections come from the local snapshot the desktop shell
hands over (`LocalSnapshot.sections`, read by `localSectionTransport`), so its panels work without an account. A
shell that predates the field reports no sections, and every section then reads as "never reported".

`view` panels use the key `section:<id>`. `resolveHostView` accepts it only when a panel of that id is
registered for the `view` placement, every other value falls back to the overview.

## Props

`SectionPanelProps`:

| Prop                | Meaning                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `nodeId`            | Node the panel belongs to.                                                                         |
| `sections`          | Latest `NodeSection` of every declared section by name.                                            |
| `observation`       | Facts about the last read (`fetchedAt`, `validUntil`, `failure`), to judge age with `freshnessAt`. |
| `nowMs`             | Time of this render. It ticks every 5 s, so ages stay correct without a new read.                  |
| `refreshIntervalMs` | Refresh interval of the visible node.                                                              |
| `active`            | Whether the workspace is visible. A panel that polls on its own stops while it is `false`.         |
| `workload`          | Selected workload, for the `workload` placement.                                                   |

`NodeSection` is `{ name, freshness, partial, tier?, collectedAt?, receivedAt?, intervalMs?, payload? }`.
`payload` exists only for `current` and `stale` sections. Read it with `parseSectionPayload(section, schema)`,
which returns `undefined` for a section without data and for a payload that does not match the schema, so one
malformed section never breaks the panel.

## States

Unknown, stale, permission missing, not available and a real zero are different things and are shown
differently. The wording lives in `section-status-model.ts`.

| State         | Badge              | Meaning                                                                                                   |
| ------------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| `current`     | Current            | Reported on schedule. The age is shown ("Updated 3 s ago").                                               |
| `stale`       | Stale              | The value is older than three intervals, or the last refresh failed. The last value is kept with its age. |
| `unknown`     | Never reported     | The host has not reported this section. No data, no zero.                                                 |
| `denied`      | Permission missing | The host policy does not share it. The hint names the policy to allow.                                    |
| `unsupported` | Not available      | Not available on this platform.                                                                           |
| (flag)        | Partial            | A bounded list. An entry that is missing is not necessarily gone.                                         |

Rules of the frame:

- A panel with several sections shows its content when any section has data, and lists the other sections that
  have none, with their state, under the content.
- Without any data, the frame explains why. Precedence: permission missing, then never reported, then not
  available.
- A `current` section without a payload is shown as `unknown`, never as an empty value.
- A refresh that fails keeps the last data and adds "Could not refresh: <message>"; the panel turns `stale` when
  the value is older than its validity window. A failure before the first answer shows an error with a retry.
- `formatSectionValue(value, unit)` shows a reported `0` as `0` and only a missing value as `—`.
- Every panel sits in its own error boundary. A panel that throws shows "This panel could not be displayed" with
  a retry and leaves its siblings and the page untouched. The log line names the panel id and the message only.

The components are exported for panels that need them in their own layout: `SectionStatusBadge`,
`SectionFreshness` and `SectionPanelFrame`.

## Capability gating

`requiresCapability` follows the same rule as the controls of the node (`capabilityGate` in the shared package):

- A host that never reported capabilities (`legacy`, `unknown` or no view at all) keeps the panel.
- A host that never offers the capability (`capabilityMissing`, `notSupported`) hides the panel.
- Any other denial (read-only mode, unreachable engine, ...) shows the panel as "Permission missing" with the
  reason, and reads nothing for it.

## Data hooks

`useNodeSections(nodeId, options)` reads every section of a node and `useNodeSection(nodeId, name, options)` reads
one. Both return a resource, `{ status: 'loading' | 'ready' | 'error', observation?, error?, sections | section }`.

- The cadence follows the visible refresh interval (at least 1 s) and relaxes to the shortest `intervalMs` of the
  current sections when they refresh more slowly, capped at 60 s. It idles at 30 s or more while no section has
  data.
- Nothing is read while the workspace is hidden, and a read in flight is aborted.
- A failed refresh keeps the last answer and backs off exponentially up to 60 s.
- A different account or node starts from an empty state, and a late answer of the previous scope is dropped.
- `options.enabled` and `options.refreshMs` override the defaults.

`SectionTransportProvider` replaces the transport below it. `createFixtureTransport(fixtures)` serves typed
fixtures behind the same hooks, so a panel can be built and tested before the host reports its section:

```tsx
<SectionTransportProvider transport={createFixtureTransport({ [nodeId]: { memoryBreakdown: fixture } })}>
    <SectionPanels placement='node' nodeId={nodeId} local={false} active refreshIntervalMs={2000} />
</SectionTransportProvider>
```

## Response shape of the section API

The server endpoints `GET /api/monitor/nodes/:id/sections` and `/sections/:name` are read through the generated
client (`listNodeSections`, `getNodeSection`, documented in `docs/spec/sections.md`). The answer is still read
tolerantly in one place, `lib/monitor/sections/section-wire.ts`:

- The list is `{ sections: [...] }`, at most 64 entries. A single section is the bare section. The readers also
  accept an array and `{ section: {...} }`, which the local collector may hand over.
- A section has `name`, `state` (`current`, `stale`, `unknown`, `denied` or `unsupported`, computed by the server on
  every read), `reportedStatus`, `validation`, `partial`, `sectionVersion` and optional `tier`, `collectedAt`,
  `receivedAt`, `intervalMs` and `payload`. `freshness` and `status` (`ok` reads as `current`) are accepted in place
  of `state`, for the sections of the local collector. The payload fields may also sit flat beside the metadata, as
  the agent sends them. The transport fields (`reportedStatus`, `validation`, `sectionVersion`) never end up in the
  payload.
- A field that does not parse is dropped and the rest of the section is kept. A section without data never
  carries a payload, whatever the response contains.
- A section the node never reported is an `unknown` answer of the server. HTTP 404 means the node is not known to
  the account and also reads as "never reported". Other failures are errors that the poller retries with backoff.

When the response shape changes, adapt `section-wire.ts` and `section-http.ts`. Panels and hooks do not change.

## Palette jumps

Every panel registered for the `node` or `view` placement adds one command palette entry,
`panel:<nodeId>:<panelId>`, with the badge "Panel". The title and `keywords` of the declaration are searched, so
the panel needs no palette code of its own. Running the entry scrolls the panel into view and moves the keyboard
focus to it once the palette has closed. A panel that `appliesTo` rejects has no entry.

## Host and hardware panels

| Panel id           | Section(s)        | Shown                                                                             |
| ------------------ | ----------------- | --------------------------------------------------------------------------------- |
| `memory-breakdown` | `memoryBreakdown` | Always. A host that never reported it shows "Never reported".                     |
| `apple-silicon`    | `appleSilicon`    | macOS nodes with the section reported or denied.                                  |
| `gpu-details`      | `gpuDetails`      | Nodes whose section lists an adapter, or reports a denied source.                 |
| `battery-ups`      | `power`           | Nodes with a battery or a UPS, or with a denied or stale source.                  |
| `os-limits`        | `osLimits`        | Nodes where inodes or file descriptors are supported, or that were denied it.     |
| `failed-services`  | `failedServices`  | Nodes that reported the section, even with an empty list, or that were denied it. |
| `hardware-health`  | `hardwareHealth`  | Nodes whose report lists at least one check. See `docs/spec/hardware-health.md`.  |

The panels follow the rules of the states above: a denied section keeps its panel with "Permission missing" and
the hint, a section the platform does not have leaves an optional panel out, and a value the host did not report
reads as `—`, never as `0`.

- **Memory breakdown** draws the top level split (used, cache, compressed, free, other) as a squarified treemap
  that is drawn by the repository (`treemap-layout.ts`) and has no dependency. The tiles are buttons, each carries
  its name, size and share as text and a pattern next to its color. Used memory drills into the containers and
  the processes of the same `collectedAt`. The parts add up to the capacity of the source; when they do not, or a
  part is missing, the badge "Breakdown incomplete" says why. A `partial` section adds the note that the lists
  are bounded.
- **Storage I/O** is a block of the storage view (`DiskQueueLatency`): queue depth as a time average, in flight,
  and the read and write latency as averages. A 95th percentile is read from the history batch with
  `percentiles=true` and is labelled as the percentile of stored interval averages, because the agent does not
  report a per operation percentile. A gap stays a gap, and an interval without a value says that the disk was reset or appeared just now.
- **Power source** is a row of the energy and cost card (`PowerSourceInfo`): the designated source with its
  coverage, the readings that overlap with the warning that they are never added, and a link to the energy
  settings.
- **Apple Silicon** shows CPU, GPU, Neural Engine and DRAM power with the combined power and the memory pressure.
  An energy counter the account may not read shows "Permission missing" with the enabling hint, never `0 W`.
- **GPU details** shows a card per adapter, deduplicated by PCI address, with video memory (dedicated and shared on
  Windows), encoder and decoder load, the PCIe link as current against maximum, and the processes. A vendor library
  that is missing reads as not available, and a process that left the list is not an error.
- **Battery and UPS** shows cycle count, design and full charge in Wh, the health percentage only when both
  capacities exist, the charge rate as charging or discharging from its documented sign, the runtime, the UPS
  block and the stale and interrupted states.
- **OS limits** shows inode use per filesystem and file descriptor use against its limit, with a missing limit
  as unknown and an unsupported filesystem as such. **Failed services** separates failed from restarting units and
  shows how many services were left out on purpose.

## Workload panels

| Panel id        | Section(s)     | Placement  | Shown                                                                                     |
| --------------- | -------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `workload-logs` | `capabilities` | `workload` | Workloads of hosts that did not explicitly lose `logRead`. Container and pod logs stream. |

The log viewer reads no section data. It declares `capabilities`, which every agent reports, so the panel mounts as
soon as the host is known, and the stream says whether the agent can serve the log. It adds the command palette
provider "Open logs" while it is mounted. See `docs/spec/log-viewer.md`.

## The `cpuTopology` section

The core load map reads `cpuTopology` through `useCpuTopology` and passes the classes to `CpuCoreHeatmap`
(`[{ id, class }]`). A machine with performance and efficiency cores shows the P and E groups, every other machine
keeps the plain order. A class of `unknown` is left out instead of guessed, and a stale topology is still used.
The field definitions come from the shared contract (`CpuTopologyCpuSchema`).

## Testing

- `frontend/test/sections-data.test.mjs`: wire readers, freshness, polling, backoff, scope reset, fixtures.
- `frontend/test/sections-ui.test.mjs`: status wording, registry ordering and validation, capability gating,
  lazy mount, error boundary, status components.
- `frontend/test/cpu-topology-section.test.mjs`: the topology reader.
- `frontend/test/log-{regex,viewer-core,stream-session,viewer-ui}.test.mjs`: the log viewer, see `docs/spec/log-viewer.md`.
- `frontend/test/{memory-breakdown,io-panel,hardware-panels,health-panels,os-limits-panels,host-panels-ui}.test.mjs`: layout,
  models, formatting, status mapping, rendering with the agent fixtures of `test/support/host-fixtures.mjs`,
  applicability and palette entries.
- The browser flow (Chromium and WebKit) registers demo panels through `panels.ts`, serves fixtures for all five
  states from the mock backend and checks ordering, lazy mount, error isolation, hidden tab polling, outages,
  view tabs, workload placement, capability gating and the account switch.

A package tests its own panel with `createFixtureTransport` and a section fixture of each state it handles.
