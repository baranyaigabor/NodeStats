# NodeStats monitoring improvements

## Global constraints

Support both the web workspace and Electron's paired and local workspace. Preserve existing layout, visual tokens and normal entry points. Reuse existing telemetry, permissions, and installed libraries. The user approved Rust work solely for memory pressure, swap activity, disk latency and interface errors/drops where the platform exposes them. Other tasks consume the telemetry. Add no new runtime dependencies, high-frequency polling, or unbounded in-memory histories. Keep user/account and node scopes isolated. Missing readings are unavailable, never zero. Preserve existing unsaved work and installed application data. No deploy or publish.

## Task 1 — Host events and workload evidence

Implement useful host timeline with clickable chart markers for observed changes (host availability or telemetry gaps, workload state changes, confirmed workload operation results where available), deduped bounded event history and accessible chronological list. Respect selected range; link known workloads to existing details and recent logs via normal permissioned controls, no automatic management calls. Distinguish observed transitions, gaps and missing/unknown intervals. Provide pending/success/failure visibility through existing controls. Use the same feature for web, desktop-local and desktop paired with existing styles, account isolation and no new polls. Make event recording reusable by the later alert task. Include regression tests and small commits. Read frontend/AGENTS.md and relevant installed Next docs. No Rust edits.

## Task 2 — Fleet and investigation charts

Enhance existing web/Electron workspace with fleet overview table plus search and filters (including workload names, offline, busy and platform); existing sidebar/host navigation preserved. Add compare hosts, workloads, and before/after time ranges with aligned time axes and cursor/zoom, explicit CPU units/core context; reuse existing history, constrain queries and avoid polling inactive views. Add host Overview, Workloads and Events navigation as appropriate with persistent status/time. Add lightweight current/peak/trend sensor summaries and sample resolution/staleness/gaps. Provide on-demand CPU per-core heatmap, aligned thermal/fan/power, memory pressure/swap, storage capacity/throughput/latency, network throughput/errors/drops per interface, availability and energy charts from genuine collector fields where available. Never invent readings, distinguish support per channel. Allow points/legends to open a workload and synchronize existing workload comparisons. Keep existing color, font, and chart style, no new dependencies. Include focused tests. No Rust edits.

## Task 3 — Practical alert rules and inbox

Build around existing web and Electron alerts. Supply duration thresholds, offline duration, disk space and repeated workload restarts when observable, recovery, cooldown, quiet hours, maintenance windows, acknowledgment and firing/resolved inbox with per-host links and alert markers via the existing event integration. Provide a historical rule preview based on actual available readings when possible. Respect prior preferences and permissions, avoid duplicate notifications and extra high-frequency polling, persist bounded scoped state, align native/web behavior, handle unknown/stale data. Use existing UI components. Include focused tests. No Rust edits.

## Task 4 — Saved views, exports and integration

Save/restore host selections/groups, chosen sensor and range for named views on web and Electron, with stable range links and CSV export for currently inspected data, preserving units/gaps. Add a read-only metrics integration for use with Grafana, preferably an authenticated Prometheus-compatible server endpoint using existing workspace data and safe scoped credentials, or scoped export API if appropriate. Reuse existing authorization and keep desktop-local data local; provide an appropriate metrics export there. Include tests for privacy, quoting, valid metric format and access. No Rust edits, extra runtime dependencies or public endpoints exposing telemetry.

## Task 5 — Approved collector metrics (run before task 2)

Implement the specifically approved metrics (memory pressure, swap activity, disk latency, per-interface errors and drops) using real OS data where available and inexpensive. Implement in the standalone client worktree /Users/boss/.t3/worktrees/nodestats-collector-metrics and mirror the changed client sources in this server worktree's client/ because desktop builds package that source. Confirm source parity. Reuse existing collection cadence and cached snapshots, avoid per-interface subprocesses or external dependencies, handle unavailable counters, warm-up, reset, elapsed time and units accurately. Keep metric names and units identical across clients; document the actual per-platform coverage for task 2. Add focused Rust tests and run cargo test/clippy or appropriate platform cross-checks. Keep existing clients/data compatible.

## Verification

Review each task against its brief and constraints. Run affected tests, typecheck, lint, production web and desktop-renderer builds; exercise actual updated workspace in visible Safari Technology Preview and Electron, including desktop local mode, using a local or isolated fixture without modifying production.
