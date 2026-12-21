# Hardware health: the `hardwareHealth` section and the fan metrics

A read-only health report of the machine that needs no load and no root, and the fan speeds it reads. It answers "is this machine healthy" in one card: drives, battery, memory errors, machine checks, disk I/O errors, thermal state, fans and the latest stability result. Every check ends in a verdict and a reason, so a red row always says why.

- Agent: `client/src/hardware_health/` (the section) and `client/src/hardware/fans.rs` (the fan reader and the metric rows).
- Wire schema and the one threshold table: `shared/src/monitor-health.ts`.
- Golden payloads: `client/src/hardware_health/golden/*.json`. The Rust tests assert them, `shared/test/monitor-health.test.mjs` parses them with the zod schema and recomputes their verdicts from the shared table, and `frontend/test/health-panels.test.mjs` renders them.
- Frontend: `frontend/src/components/monitor/health/` (the panel `hardware-health`, system group, host overview).
- The section follows the rules of `docs/spec/contracts.md` ("Adding a sample section"): a flat object next to the registry metadata. It is collected in the slow tier and delivered on change, refreshed every hour, so its `intervalMs` is `3600000`.

## Verdicts

| Verdict       | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `ok`          | The check ran and found nothing wrong.                                                    |
| `warning`     | The check ran and found something that needs attention.                                   |
| `critical`    | The check ran and found a failure.                                                        |
| `unavailable` | The check could not run. The reason says why. It is never a pass and never counted as ok. |

The overall verdict is the worst verdict among the checks that ran. Checks that could not run are counted in `summary.unavailable` and do not turn a healthy machine yellow. A report where no check ran is `unavailable`. A verdict a reader does not know (a newer agent) reads as `unavailable`.

## Payload

```json
{
    "overall": "warning",
    "summary": { "ok": 4, "warning": 3, "critical": 0, "unavailable": 1 },
    "observedAt": "2026-12-21T10:00:00Z",
    "checks": [
        {
            "id": "battery",
            "verdict": "warning",
            "reason": "The battery holds 79% of its design capacity.",
            "value": 79,
            "unit": "%",
            "items": [
                {
                    "name": "Internal battery",
                    "verdict": "warning",
                    "reason": "79% of the design capacity after 412 cycles.",
                    "value": 79,
                    "unit": "%"
                }
            ]
        }
    ]
}
```

Every field is optional on the reader side. `reason` has at most 160 characters. There are at most 16 checks and 32 items per check. The `checks` always come in the order below. A check the agent adds later carries its own text id and is shown after the known ones.

## Checks

| Id                 | Source                                                                                                                  | `ok`                         | `warning`                                      | `critical`                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------- | ----------------------------------- |
| `smart`            | The `storage.smart.<id>.*` rows of the sampler (smartctl). No second read.                                              | Every drive passed.          | Media errors on a passing drive.               | A drive failed its self-assessment. |
| `ssdWear`          | `storage.smart.<id>.endurance` (NVMe).                                                                                  | At most 80% used.            | More than 80% used.                            | More than 95% used.                 |
| `battery`          | The battery reader of the power section: full charge capacity against design capacity, with cycle count.                | At least 80% of design.      | Below 80%.                                     | Below 60%.                          |
| `memoryEcc`        | Linux EDAC `ce_count` and `ue_count`.                                                                                   | No uncorrected, none rising. | Corrected errors rose within 24 h.             | Any uncorrected error.              |
| `machineChecks`    | Linux `/proc/interrupts` (MCE) and the kernel log, Windows System log (WHEA).                                           | None in the last 24 h.       | Corrected events.                              | A fatal or uncorrected event.       |
| `diskIoErrors`     | A bounded scan of the log of the last 24 h: macOS `log show`, Linux `journalctl -k` (then `dmesg`), Windows System log. | None.                        | 1 to 24 events.                                | 25 events or more.                  |
| `thermalState`     | macOS thermal pressure level, Linux throttle counters.                                                                  | Nominal or fair.             | Serious, or the throttle counter rose in 24 h. | Critical.                           |
| `fans`             | The `fan.*` rows of the sampler.                                                                                        | Every fan reports a speed.   | A fan is stopped while the machine is 80 °C.   | A fan is stopped while it is 90 °C. |
| `stabilityFailure` | The latest result of a stability test that ran on this machine (see "Stability results").                               | The test found no errors.    | Never.                                         | The test found errors.              |

The numbers live in the one table `HEALTH_THRESHOLDS` (`shared/src/monitor-health.ts`) and are mirrored in `client/src/hardware_health/thresholds.rs`. A test recomputes the verdicts of the golden payloads with the shared table, so a number changed on one side only fails a test.

### What is `unavailable`, and why

- macOS: memory error counters and machine checks are not exposed to a normal account. SMART needs the smartctl collection to be on.
- Windows: the thermal speed limit is reported to the desktop app only, and memory errors appear under machine checks (WHEA).
- Linux without EDAC (no ECC memory or no driver), without Intel throttle counters, or with a kernel log the account may not read (the reason says "not readable").
- No battery: the check is `unavailable` with the reader's reason, because the machine has no battery to judge.
- No sample yet: the first collection can run before the sampler published its first sample. The SMART checks then say so, the fan check reads the fans directly, and the next slow collection fills the rest in.

### Log scans

The log readers are bounded and never run every second. They look at the last 24 hours, run at most once in 30 minutes (the result, a failure too, is cached), and stop after 40 seconds. A log that cannot be read gives `unavailable` with the reason. The macOS reader counts hard errors only for the verdict (the I/O, media and reset markers of the storage drivers). Soft NVMe command completion errors are mostly aborted commands: they are named in the reason and do not change the verdict.

## Fan metrics (W3)

Fans are normal metric rows of the sampler, group `temperature` (Thermals), scope `host`, unit `RPM`.

| Key           | Meaning                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `fan.count`   | Number of fans, unit `fans`. `0` means the machine has no fan. A missing value (with a reason) means "cannot tell". |
| `fan.<n>.rpm` | Current speed of fan `n` (zero based). On Windows the speed WMI reports is the target speed, which the label says.  |
| `fan.<n>.min` | Minimum speed, when the source knows it.                                                                            |
| `fan.<n>.max` | Maximum speed, when the source knows it.                                                                            |

The keys are registered in `shared/src/monitor-health.ts` (`FAN_COUNT_KEY`, `fanMetricKey`, `parseFanMetricKey`).

- macOS reads the AppleSMC keys `FNum`, `F<n>Ac`, `F<n>Mn` and `F<n>Mx` through an IOKit user client. It needs no root. `FNum = 0` is the answer "no fan" (a MacBook Air).
- Linux reads the hwmon `fan<N>_input` files. This replaces the former `system.<sensor>.fan<N>_input` rows of the Linux sampler, which are no longer emitted so a fan is not listed twice. History stored under the old keys is not renamed.
- Windows asks WMI (`Win32_Fan`). Many boards expose none, and the reading is the target speed only.

### Prometheus

The Prometheus snapshot (`shared/src/metrics-export.ts`) exports the fan rows as gauges with a `fan` label that holds the zero based index: `nodestats_fan_count`, `nodestats_fan_speed_rpm{fan="0"}`, `nodestats_fan_minimum_speed_rpm{fan="0"}` and `nodestats_fan_maximum_speed_rpm{fan="0"}`. A row whose unit is not `RPM`, whose key does not parse with `parseFanMetricKey` or that has no value is left out.

## Stability results

`stabilityFailure` is the check a stability test feeds. The agent keeps the latest result in `client/src/hardware_health/stability.rs`. The benchmark side reports it once a stability run ends:

```rust
hardware_health::stability::publish(hardware_health::stability::Outcome::new(error_count, "Memory pattern test, 3 passes"));
```

| Result of the run                   | Verdict       | Reason                                                |
| ----------------------------------- | ------------- | ----------------------------------------------------- |
| No run has finished on this machine | `unavailable` | "No stability check has run on this machine yet."     |
| The run finished with `errors == 0` | `ok`          | "The last stability check found no errors."           |
| The run finished with `errors > 0`  | `critical`    | "The last stability check found N error(s). `detail`" |

`value` is the error count with the unit `errors`. `detail` is cut to 100 characters. Only the latest result is kept, so a later clean run clears the alert. The result lives in memory: after an agent restart the check is `unavailable` again, and an open incident stays as it is (see the no-data policy below) until a new result arrives. The section is delivered on change and collected in the slow tier, so a result shows up within one slow collection after `publish` is called. The check is a part of every report, so a machine that never ran a stability test shows one "Not checked" row.

Neither `publish` nor the check id needs a change in the benchmark files beyond that one call.

## Alerts (D5)

Decision D5: SMART failure, uncorrected ECC and a stability failure alert by default. Every other verdict is shown on the card and never alerts.

The rules go through the shared alert engine (`docs/spec/alerts.md`). `HEALTH_ALERTABLE_CHECK_IDS` (`smart`, `memoryEcc`, `stabilityFailure`) in `shared/src/monitor-health.ts` is the one list.

| Check              | Rule key                           | Preference         | Title                    |
| ------------------ | ---------------------------------- | ------------------ | ------------------------ |
| `smart`            | `hardware_health:smart`            | `smartFailure`     | Drive SMART failure      |
| `memoryEcc`        | `hardware_health:memoryEcc`        | `memoryEcc`        | Uncorrected memory error |
| `stabilityFailure` | `hardware_health:stabilityFailure` | `stabilityFailure` | Stability check failure  |

- The three preferences are booleans, on by default (`false` switches one off). They live in the free-form alert preferences of the account, so no table or migration changes. `rule_key` is plain text.
- Only a `critical` verdict breaches. `ok` and `warning` count as healthy. A verdict `unavailable`, a missing check, a section that is not `current` (older than three times its interval, denied, unreadable) is unknown. The no-data policy is `keep`: it neither opens nor resolves an incident.
- The rule fires on the first critical observation (`forDurationMs` is 0), because the agent already decided over a window. The title is the rule label and the body is the reason of the check, for example "Drive disk0 reports a SMART failure." Cooldown, quiet hours, maintenance, snoozes and recovery notices behave as for the other rules.
- Server: `AlertEvaluator` reads the stored `hardwareHealth` section of every node of the account (`backend/src/monitor/alerts/health-observations.ts`). Disabling a preference, or turning server evaluation off, closes the open incidents silently.
- Device: `createAlertMonitor` (`shared/src/workspace-panel.cts`) reads `health` of the local node, taken from the local sections of the desktop collector. It covers this machine only, because the summary feed carries no sections. A remote node is alerted by the server evaluator, which needs server evaluation to be on.
- A snooze with the rule scope `hardware_health` covers all three rules.
- Settings: the three toggles are in the alert settings of the desktop app.
