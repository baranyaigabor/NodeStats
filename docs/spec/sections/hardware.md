# Hardware sections: `appleSilicon`, `gpuDetails`, `power`

Three optional sample sections that carry hardware detail the metric list cannot express: Apple Silicon chip power and memory pressure, graphics adapters with their processes, and batteries with UPS devices.
They follow the section rules of `docs/spec/contracts.md` ("Adding a sample section"): a flat JSON object that holds the payload fields next to the registry metadata (`tier`, `status`, `collectedAt`, `partial`, `intervalMs`, the cadence at which the section reaches the server), a section name that is a camelCase identifier, and the rule that an absent section means no change and never a deletion.

- Agent: `client/src/hardware/` (`apple_silicon`, `gpu_details`, `power_devices`).
- Wire schemas: `shared/src/sections/hardware.ts` (`HARDWARE_SECTION_PAYLOADS`, one zod object per section, without metadata).
- Golden payloads: `client/src/hardware/golden/*.json`. The Rust tests assert them and `shared/test/hardware-sections.test.mjs` parses them with the zod schemas, so the agent and the schemas cannot drift apart.

## Conventions

- Casing is `camelCase`. Every payload field is optional. A consumer must read a missing field as "not reported", never as zero.
- Units are in the field name: `W` watts, `Wh` watt hours, `V` volts, `C` degrees Celsius, `Mhz`, `Bytes`, `Percent` (0 to 100), `Minutes`, `Seconds`.
- A real zero is a number (`cycleCount: 0`, `chargeRateW: 0`, `watts: 0`). The states below are never expressed as zero.
- Fields with an unknown value are left out, never filled with a default. An unknown enum value written by a newer agent reads as `other` or `unknown`.
- Every list is bounded (see "Limits"). A bounded list is a sample of the state: a process missing from `gpuDetails.processes` has not exited.
- No payload field has the name `tier`, `status`, `collectedAt`, `partial` or `intervalMs`, because the registry owns them at the top level of the section.

### Status semantics

The same five values appear at three levels: the section (written by the registry), a source (`sources.<name>`) and an entry (an adapter, a device, a chip domain).

| Status        | Meaning                                                                                                   | Value fields |
| ------------- | --------------------------------------------------------------------------------------------------------- | ------------ |
| `ok`          | Values were read within the freshness window of the tier.                                                 | present      |
| `stale`       | The value is older than its freshness window (a UPS that missed 3 polls). The original time is kept.      | last values  |
| `unknown`     | Nothing was read yet, or the read failed without a more specific cause (server down, zero over a window). | absent       |
| `denied`      | The source exists but this account may not read it.                                                       | absent       |
| `unsupported` | The platform, the hardware or the vendor library behind the source is not there.                          | absent       |

- A source that is only partly readable stays `ok` and names the gap in `reason`: `no reading for: cpu, ane, dram` or `may not read: fan`. `denied` is used only when nothing could be read.
- `reason` is a short English text of at most 160 characters. It never contains credentials, paths of other users or payload data.
- A section whose own `status` is not `ok` keeps the stored state on the server (`sectionIsCurrent`). A section that goes out with metadata only is valid, so every payload field is optional in the schemas.

### Tolerant parsing

The zod schemas drop a value that does not fit its range instead of failing the section (`utilizationPercent: 140` is dropped, never clamped). A list longer than its bound is dropped as a whole. Unknown fields are ignored. A payload that is not an object is rejected, which the ingest treats as an absent section.

## `appleSilicon`

|          |                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------- |
| Platform | macOS only. The section is not registered on Linux or Windows.                                          |
| Tier     | `fast` (about one second). IOReport deltas cost a few milliseconds and the section is about live power. |
| Delivery | With every sample, so a stalled collection shows as `stale` instead of vanishing.                       |
| Partial  | No.                                                                                                     |
| Sources  | `ioreport` (chip power), `memoryPressure` (kernel values).                                              |

### Fields

| Field                                                             | Type / unit                     | Notes                                                                               |
| ----------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------- |
| `chip.appleSilicon`                                               | boolean                         | `false` on an Intel Mac or when `hw.optional.arm64` is not set.                     |
| `chip.name`                                                       | string                          | CPU brand string, for example `Apple M5 Pro`, at most 64 characters.                |
| `chip.family`                                                     | `M<generation>`                 | Only when the brand follows `Apple M<n> [Pro\|Max\|Ultra]`.                         |
| `chip.variant`                                                    | `base`, `pro`, `max`, `ultra`   |                                                                                     |
| `energy.windowMs`                                                 | integer, milliseconds           | Length of the window the watts average over.                                        |
| `energy.cpu`, `gpu`, `ane`, `dram`                                | domain object                   | `status`, `watts` (average power over the window), `reason`.                        |
| `energy.combinedWatts`                                            | number, W                       | CPU + GPU + ANE, same definition as `powermetrics`. Only when all three are `ok`.   |
| `memoryPressure.level`                                            | `normal`, `warning`, `critical` | `kern.memorystatus_vm_pressure_level` (1, 2, 4). Other codes are left out.          |
| `memoryPressure.freePercent`                                      | integer 0 to 100                | `kern.memorystatus_level`, the percentage of memory the system counts as available. |
| `memoryPressure.swapTotalBytes`, `swapUsedBytes`, `swapEncrypted` | bytes, boolean                  | `vm.swapusage`.                                                                     |
| `sources.ioreport`                                                | source state                    | `ok` with a reason when some domains are missing.                                   |
| `sources.memoryPressure`                                          | source state                    |                                                                                     |

There is no package energy field, because IOReport exposes none. Per cluster and per accelerator channels (`MCPU0`, `PACC_0`, `DCS0`, `AMCC0`, `DISP0`, PCIe ports) are ignored on purpose: the four domain counters are the documented, non-overlapping set.

### How the power is derived

1. The agent opens `/usr/lib/libIOReport.dylib` with `dlopen` and subscribes to the `Energy Model` group. The library is never linked, so the agent starts on a system without it. Missing library, symbol or group is `unsupported`. A refused subscription is `denied`. A failed sample is `unknown` and retried with the next collection.
2. Two samples are subtracted by `IOReportCreateSamplesDelta`. The first collection takes a priming sample and waits 250 ms, later collections use the previous sample, so the window is the collection interval.
3. A channel is a domain counter when its name is `CPU Energy`, `GPU Energy`, `ANE` or `ANE<n>`, `DRAM` or `DRAM<n>`. A `DIE_<n>_` prefix (Ultra chips) is stripped and the dies are added up. When a chip reports a total next to the dies, the total wins so no energy is counted twice.
4. Every channel carries its own unit label. `J`, `mJ`, `uJ` (`µJ`) and `nJ` are converted per channel. The unit of one domain differs between generations (on an M5 Pro the CPU counter is in `mJ`, the GPU counter in `nJ`). An unrecognised unit makes that domain `unsupported`. A channel layout without any known domain makes every domain `unsupported`. The agent never scales by a guess.
5. A negative delta is `unknown`. A power above 600 W per domain is `unknown` (a wrong unit would otherwise look like a real value). A window shorter than 50 ms is `unknown`.
6. **Withheld counters.** Without elevated rights a normal account reads an exact zero from the CPU, DRAM and ANE counters on macOS 27 (observed on an M5 Pro; the GPU counter stays live). A domain that is always powered (CPU, DRAM) cannot draw exactly 0 W over a window of 200 ms or more, so it is reported as `denied` with an explanatory reason instead of `0 W`. While such a counter is withheld, a zero from GPU or ANE cannot be told apart from a withheld reading and is `unknown`. When the CPU and DRAM counters advance, a GPU or ANE zero is a real `0 W`.
7. The cause of the zero was observed but not proven without administrator rights, so the reason says "elevated access may be required" and nothing stronger.

The explicit opt-in `powermetrics` sampler of `client/src/macos.rs` is unchanged. It keeps publishing `power.soc.*` metrics when the user allowed it and remains the fallback for chip power where a domain here is `denied`.

### Generations covered by fixtures

`client/src/hardware/apple_silicon/energy/fixtures/` holds one TSV dump per layout: `group`, `name`, `unit`, `delta` for every simple channel of the `Energy Model` group.

| Fixture                                                                   | Origin                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `m5-pro-unprivileged-idle.tsv`, `-loaded.tsv`                             | Measured on an M5 Pro, macOS 27.2.1, normal account (364 channels, 1 s window).                                                                                                    |
| `m5-pro-privileged-reconstructed.tsv`                                     | Reconstructed: same channel names, plausible values for an account with rights.                                                                                                    |
| `m1-`, `m2-max-`, `m3-pro-`, `m4-`, `m1-ultra-reconstructed.tsv`          | Reconstructed from the published channel naming of each generation (`ANE` versus `ANE0`, `DRAM` versus `DRAM0`, `mJ`, `uJ` and `nJ` GPU counters, `DIE_0_` and `DIE_1_` channels). |
| `totals-and-dies-`, `renamed-channels-`, `unknown-unit-reconstructed.tsv` | Synthetic edge cases for double counting, a changed layout and a new unit.                                                                                                         |

Only the M5 Pro dumps were captured on real hardware. The other generations are reconstructions and must be re-captured when a machine of that generation is available (`IOReportCreateSamplesDelta` over the `Energy Model` group, simple channels only).

### Example, normal account on an M5 Pro

```json
{
    "chip": { "appleSilicon": true, "name": "Apple M5 Pro", "family": "M5", "variant": "pro" },
    "energy": {
        "windowMs": 1000,
        "cpu": {
            "status": "denied",
            "reason": "the CPU energy counter does not advance for this account although the domain is always powered; elevated access may be required"
        },
        "gpu": { "status": "ok", "watts": 0.053 },
        "ane": {
            "status": "unknown",
            "reason": "a zero cannot be told from a withheld reading while the CPU or DRAM counter is withheld"
        },
        "dram": {
            "status": "denied",
            "reason": "the DRAM energy counter does not advance for this account although the domain is always powered; elevated access may be required"
        }
    },
    "memoryPressure": {
        "level": "normal",
        "freePercent": 50,
        "swapTotalBytes": 22548578304,
        "swapUsedBytes": 20871454720,
        "swapEncrypted": true
    },
    "sources": {
        "ioreport": { "status": "ok", "reason": "no reading for: cpu, ane, dram" },
        "memoryPressure": { "status": "ok" }
    }
}
```

An Intel Mac sends `chip.appleSilicon: false`, no `energy` and `sources.ioreport.status: "unsupported"`, but still reports `memoryPressure`.

## `gpuDetails`

|          |                                                                                                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform | Linux, Windows and macOS. Every platform reports the sources it has and `unsupported` for the rest.                                                                    |
| Tier     | `medium` (5 to 15 seconds).                                                                                                                                            |
| Delivery | With every sample.                                                                                                                                                     |
| Partial  | Only where `processSource` is `available`: adapters are bounded at 16 and processes at 64, ranked by memory. Without a process source (macOS) the section is complete. |

### Sources

| Source       | Platform       | Provides                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nvml`       | Linux, Windows | NVIDIA through `libnvidia-ml` or `nvml.dll`, loaded with `dlopen` (`nvml-wrapper`). Utilization, encoder and decoder, memory, temperature, power and limit, fan, clocks, current and maximum PCIe generation and width, per process memory. A missing library is `unsupported`, a refusal `denied`, anything else `unknown`. Initialisation is retried only every few minutes.                                                         |
| `sysfs`      | Linux          | `/sys/class/drm/card<N>/device` per adapter: PCI identity, driver, PCIe link, and for amdgpu `mem_info_*`, `gpu_busy_percent`, `mem_busy_percent`, hwmon temperature, power, fan and clocks.                                                                                                                                                                                                                                           |
| `fdinfo`     | Linux          | Per process memory from `/proc/<pid>/fdinfo` (`drm-memory-vram`, `drm-memory-gtt`, `drm-total-*`), counted once per `drm-client-id`. Scanned only when an adapter with a driver that publishes the statistics exists (`amdgpu`, `i915`, `xe`, `msm`, `panfrost`, `panthor`, `v3d`, `nouveau`, `asahi`). Bounded at 8192 processes, 1024 descriptors per process and 250 ms. Another user's process is not readable without privileges. |
| `windows`    | Windows        | The DirectX adapter registry and the GPU performance counters, one bounded PowerShell query per collection. Every counter instance names its adapter by LUID, so each figure belongs to one adapter, and **dedicated** (on the card) is kept apart from **shared** (system memory the adapter uses). Per process dedicated and shared memory and the busy engines.                                                                     |
| `ioregistry` | macOS          | `IOAccelerator` entries: model, core count, utilization from the driver statistics. Apple Silicon has one unified pool, which is reported as shared memory. Intel Macs with an AMD adapter also report its video memory.                                                                                                                                                                                                               |

Each source has its own entry in `sources`. Entries a platform does not have are absent, not `unsupported`.

`processSource` (optional) is `available` when at least one source of the platform lists processes (`nvml`, `fdinfo`, `windows`) and `unsupported` when none does (macOS: `ioregistry` only). With `unsupported` the `processes` list is empty by construction, not because nothing uses the adapter, and a viewer leaves out the sentence about the bounded process list. An agent that predates the field omits it; a viewer then treats an `ioregistry`-only `sources` object as `unsupported`. Apple Silicon reports no `memory.sharedTotalBytes` (one unified pool, no separate size), so a viewer shows the used amount only.

### Deduplication

The same adapter is reported by several sources. Sources are merged in the order above, and the first reading that has a field keeps it.

1. Adapters with the same normalised PCI address (`0000:01:00.0`, lower case, four digit domain) are one adapter. Its `id` is `pci:<address>`.
2. Adapters with the same native `id` are one adapter.
3. An adapter without an address (a Windows LUID adapter, a macOS entry) joins an adapter with the same `pciId` (`vendor:device`) only when exactly one adapter of each side has it. Two identical cards are therefore never mixed up, and in that case both sources stay listed (the duplication is visible rather than wrong).

Processes follow the adapter ids. A process reported on an unknown adapter joins the only adapter when there is exactly one. A process seen by two sources is one entry with the union of their figures.

### Fields of an adapter

| Field                                                                  | Type / unit                                             | Notes                                                                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                                   | string                                                  | `pci:<address>`, `drm:card<N>`, `luid:<luid>`, `nvml:<index>`, `macos:<n>`.                                                             |
| `vendor`                                                               | `nvidia`, `amd`, `intel`, `apple`, `microsoft`, `other` | From the PCI vendor id.                                                                                                                 |
| `status`, `reason`                                                     | status, string                                          | `ok` when any source delivered values. `reason` names unreadable fields (`may not read: fan`). `denied` only when nothing was readable. |
| `sources`                                                              | string list                                             | The sources that saw the adapter, sorted.                                                                                               |
| `name`, `driver`, `driverVersion`, `pciAddress`, `pciId`               | strings                                                 | `pciId` is `vvvv:dddd`, lower case hexadecimal.                                                                                         |
| `coreCount`                                                            | integer                                                 | macOS GPU cores.                                                                                                                        |
| `memory.dedicatedTotalBytes`, `dedicatedUsedBytes`                     | bytes                                                   | Memory on the card (VRAM).                                                                                                              |
| `memory.sharedTotalBytes`, `sharedUsedBytes`                           | bytes                                                   | System memory the adapter uses (GTT, shared GPU memory, unified memory).                                                                |
| `utilizationPercent`, `memoryControllerPercent`                        | percent                                                 |                                                                                                                                         |
| `encoderPercent`, `decoderPercent`                                     | percent                                                 | NVML only.                                                                                                                              |
| `temperatureC`                                                         | degrees Celsius                                         | -50 to 250.                                                                                                                             |
| `powerW`, `powerLimitW`                                                | watts                                                   | Present power and the configured limit.                                                                                                 |
| `fanPercent`, `fanRpm`                                                 | percent, rpm                                            |                                                                                                                                         |
| `clocks.graphicsMhz`, `clocks.memoryMhz`                               | MHz                                                     |                                                                                                                                         |
| `pcie.generation`, `pcie.width`, `pcie.maxGeneration`, `pcie.maxWidth` | integers                                                | Generation 1 to 7 from the link speed (`2.5 GT/s` is 1), width in lanes.                                                                |

### Fields of a process

| Field                           | Type / unit                      | Notes                                                                                                                                                                             |
| ------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pid`, `adapterId`              | integer, string                  |                                                                                                                                                                                   |
| `name`                          | string                           | From the source, otherwise from the live process table. A process that ended in between keeps only its `pid`.                                                                     |
| `kind`                          | `compute`, `graphics`, `unknown` |                                                                                                                                                                                   |
| `dedicatedBytes`, `sharedBytes` | bytes                            | Absent when the driver does not report them. A reported 0 is a real zero and is kept.                                                                                             |
| `memoryStatus`                  | status                           | `ok` when a figure is present. `unsupported` when the driver does not report per process memory (NVIDIA under WDDM). `denied` for a process of another user. `unknown` otherwise. |
| `sources`                       | string list                      |                                                                                                                                                                                   |

## `power`

|          |                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------- |
| Platform | Linux, Windows and macOS for batteries. The UPS adapter works wherever a NUT server is reachable. |
| Tier     | `medium` (5 to 15 seconds).                                                                       |
| Delivery | With every sample.                                                                                |
| Partial  | No. Batteries and UPS devices are the complete list (at most 32).                                 |
| Sources  | `battery` and `ups`, always both in `sources`.                                                    |

### Fields

| Field                            | Type / unit     | Notes                                                                                                                                                                                                                                                                       |
| -------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `powerSource`                    | `ac`, `battery` | What feeds the machine. A discharging battery without online mains is `battery`. An online adapter or a charging or full battery is `ac`. A battery that merely does not charge is no evidence (the second battery idles). A UPS never decides it. Absent without evidence. |
| `devices`                        | list            | Batteries first, then UPS devices, each group ordered by `id`.                                                                                                                                                                                                              |
| `sources.battery`, `sources.ups` | source state    | `battery` is `unsupported` on a desktop. `ups` is `unsupported` until NUT is configured.                                                                                                                                                                                    |

Fields of a device (`devices[]`):

| Field                                         | Type / unit                                                  | Notes                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `id`, `kind`, `source`                        | string, `battery` or `ups`, `sysfs`, `iokit`, `wmi` or `nut` | `id` is `sysfs:BAT0`, `iokit:AppleSmartBattery`, `wmi:<n>`, `nut:<ups>`.                                              |
| `status`, `reason`                            | status, string                                               | Per device. A UPS that missed polls is `stale`.                                                                       |
| `name`, `manufacturer`, `model`, `technology` | strings                                                      | At most 64 characters.                                                                                                |
| `collectedAt`                                 | ISO-8601 with offset                                         | The collection time. A UPS keeps the time of its last successful poll.                                                |
| `state`                                       | `charging`, `discharging`, `full`, `notCharging`, `unknown`  | macOS follows the measured current, because the charger flag stays set under a heavy load on a weak adapter.          |
| `acOnline`                                    | boolean                                                      | Whether an adapter supplies this device.                                                                              |
| `percent`                                     | percent                                                      | Charge relative to the full charge capacity.                                                                          |
| `cycleCount`                                  | integer                                                      | A real `0` is a number.                                                                                               |
| `designWh`, `fullChargeWh`, `currentWh`       | watt hours                                                   | Design capacity, capacity when full today, energy now.                                                                |
| `healthPercent`                               | percent                                                      | `100 * fullChargeWh / designWh`, only when both are known.                                                            |
| `capacityBasis`                               | `reported`, `voltageEstimate`                                | `voltageEstimate`: the platform reports charge (mAh or µAh) and the agent multiplied it by the pack voltage.          |
| `chargeRateW`                                 | watts, **signed**                                            | **Positive while charging, negative while discharging**, zero when idle. Never the absolute value.                    |
| `voltageV`                                    | volts                                                        |                                                                                                                       |
| `timeToEmptyMinutes`                          | minutes                                                      | Only while discharging. A platform estimate wins, otherwise `currentWh / -chargeRateW`. Above one week it is dropped. |
| `timeToFullMinutes`                           | minutes                                                      | Only while charging, same rules.                                                                                      |
| `ups.runtimeSeconds`                          | seconds                                                      | NUT `battery.runtime`.                                                                                                |
| `ups.loadPercent`                             | percent, 0 to 200                                            | NUT `ups.load`.                                                                                                       |
| `ups.inputVoltageV`, `ups.outputVoltageV`     | volts                                                        | NUT `input.voltage`, `output.voltage`.                                                                                |
| `ups.statusFlags`                             | string list                                                  | The tokens of NUT `ups.status` (`OL`, `OB`, `LB`, `CHRG`, …), at most 16.                                             |
| `ups.missedPolls`                             | integer                                                      | Polls since the last answer.                                                                                          |

### Platform readers

| Platform | Source                                                                                                                                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | `/sys/class/power_supply`: batteries and kernel UPS devices, mains adapters for `acOnline`. Up to 16 supplies. A device with unreadable attributes is `ok` with a reason, or `denied` when nothing is readable. A driver that reports only charge and voltage is converted and marked `voltageEstimate`. |
| macOS    | The `AppleSmartBattery` registry entry (`CycleCount`, `DesignCapacity`, `AppleRawMaxCapacity`, `InstantAmperage`, `Voltage`, …).                                                                                                                                                                         |
| Windows  | The `root/wmi` battery classes through one PowerShell CIM query (`BatteryStaticData`, `BatteryFullChargedCapacity`, `BatteryCycleCount`, `BatteryStatus`). Up to 8 batteries. The WMI unknown sentinel is not a measurement.                                                                             |

A machine without a battery reports `sources.battery.status: "unsupported"` and no battery device. Out of range values (a voltage below 3 V, an implausible time) are left out.

### UPS through NUT (opt-in, read only)

Nothing is polled until the configuration names a server. The adapter speaks the Network UPS Tools text protocol and sends only `LIST UPS`, `LIST VAR <ups>` and a best effort `LOGOUT`. It never sends `USERNAME`, `PASSWORD`, `SET`, `INSTCMD` or `FSD`, and it never logs a response.

```toml
[nut]
host = "127.0.0.1"
port = 3493
ups = "myups"
```

| Setting | Environment variable | Notes                                                                                                                      |
| ------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `host`  | `NODESTATS_NUT_HOST` | Required, switches the adapter on. A host name or address of at most 253 characters, validated before it reaches a socket. |
| `port`  | `NODESTATS_NUT_PORT` | Default `3493`.                                                                                                            |
| `ups`   | `NODESTATS_NUT_UPS`  | One UPS name. Without it every UPS of the server is read, at most 4.                                                       |

- The environment wins over the file. The settings are re-read with the policy, so removing them stops the polling within seconds. A malformed table or an environment port without a host contributes nothing (fail closed) and `sources.ups` says `unknown`.
- Limits: connect 2 s, each read or write 2 s, 5 s per poll, one line at most 1024 bytes, 1024 lines, 128 KiB per response, 512 variables per UPS. At most one poll every 5 seconds, a shorter section interval reuses the cache.
- A UPS that stops answering keeps its last values with `ups.missedPolls`, becomes `stale` after 3 missed polls and is dropped after 10. `sources.ups` states the reason (`cannot connect to the UPS server: …`).
- `ERR ACCESS-DENIED` is `denied`. `ERR DATA-STALE` (the UPS driver is interrupted) is `unknown`. A refused or timed out connection is `unknown`. No configuration is `unsupported`.

State from the NUT status flags: `CHRG` is `charging`, `DISCHRG` or `OB` is `discharging`, `OL` is `full` at 100 percent and `notCharging` below, anything else `unknown`.

## Limits

| Limit                               | Value                                                                        |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| Serialized size of one section      | 262 144 bytes (`SECTION_MAX_BYTES`), the sections stay below a few kilobytes |
| `gpuDetails.adapters` / `processes` | 16 / 64                                                                      |
| `power.devices`                     | 32                                                                           |
| `sources` entries                   | 16                                                                           |
| `reason`                            | 160 characters                                                               |
| Names, models, drivers              | 64 characters                                                                |
| `id`                                | 128 characters                                                               |
| Chip power per domain               | 600 W (`appleSilicon`)                                                       |

## Server integration

The schemas are exported from `@fullstack-starter/shared` as `HARDWARE_SECTION_PAYLOADS`. A backend or frontend package registers a typed section with one line in `SAMPLE_SECTION_SCHEMAS`:

```ts
import { HARDWARE_SECTION_PAYLOADS } from './sections/hardware.js'

export const SAMPLE_SECTION_SCHEMAS = {
    // ...
    power: withSectionMeta(HARDWARE_SECTION_PAYLOADS.power),
} as const
```

A sink stores a section only when `sectionIsCurrent(meta)` is true, scopes it by node and account and stamps it with the server receive time. A section with status `denied` or `unsupported` leaves the stored state as it is and may be recorded as a state by a sink that declares its payload fields optional.

## Security

- All input is parsed into typed values before use: sysfs and registry attributes are read with a size bound, NVML and IOReport results are checked for range, the NUT protocol lines are bounded and validated, and the PowerShell output is parsed as JSON.
- The NUT host name, port and UPS name are validated, so a configuration value can never add a second command to the connection. The agent never reads or sends NUT credentials.
- The process list is a bounded sample. Process names come from the local process table and are cut to 64 characters.
- Nothing in these sections contains a serial number, account data or a credential.

## Verification evidence

The unit tests assert every parser against fixtures (IOReport channel dumps, an NVML fake behind a trait, sysfs trees, NUT transcripts, a macOS registry capture, Windows counter JSON). The golden files in `client/src/hardware/golden/` fix the wire shape of every section: the Rust tests compare the agent output with them (`NODESTATS_UPDATE_GOLDEN=1 cargo test` rewrites them) and `shared/test/hardware-sections.test.mjs` parses the same files with the zod schemas and checks that no field is dropped.
