# Frame time statistics and throttling events

This document specifies the frame time percentiles, the 1% and 0.1% low frame rates and the throttling events of the
desktop app (sections 2.1, 5.2 and 5.3). The statistics are computed in the native overlay helper
(`desktop/overlay/src/frametime.rs`), validated and published by the desktop shell (`desktop/src/frame-metrics.cjs`,
`desktop/src/throttle-monitor.cjs`) and drawn by `frontend/src/components/desktop/FrametimeChart.tsx` and the throttling
bands of `frontend/src/components/monitor/Timeline.tsx`.

## Scope and honesty rules

- The values describe the foreground application the overlay is tracking, not the machine.
- A frame time distribution exists only for sources that deliver one real interval per presented frame. An FPS estimate
  without frame intervals never produces a distribution. Every derived field is then absent, never zero.
- Every reading says whether it is measured, estimated or missing. The `scope` of a metric starts with `Measured:`,
  `Estimated:` or `Missing:`.
- The values stay on the machine. They are added to the local sample after it was forwarded to the reporting agent, so
  they are part of the local snapshot and the local history, but they are never uploaded and never reach the backend.

## Sources per platform

| Platform             | Frame intervals                                                        | Frame statistics                    |
| -------------------- | ---------------------------------------------------------------------- | ----------------------------------- |
| Windows              | PresentMon `DisplayedTime` of the foreground process, dominant chain   | Measured                            |
| Linux X11/XWayland   | X11 Present completion timestamps (`ust`) of the focused client window | Measured                            |
| Linux, XDamage       | Window update rate only                                                | Missing (estimate, no distribution) |
| Linux native Wayland | None                                                                   | Missing                             |
| macOS                | Metal HUD and ScreenCaptureKit deliver a rate, not frame intervals     | Missing                             |

Only one swap chain is counted on Windows: the chain with the most displayed frames in the window. Overlay and video
chains of the same process are ignored, so they cannot skew the percentiles.

The capture runs only while the HUD is enabled and shows an FPS line or one of the frame statistics lines
(`frametime`, `low1`, `low01`). Without the HUD there is no capture. The frame time card of the local node then says
why: `Enable the HUD to record frame times.`, `Add FPS or Frame time to the HUD to record frame times.` or
`Waiting for frames from the foreground application.`; on macOS it stays hidden. This keeps the cost of the ETW and X11
listeners at zero for people who do not use them.

## Window and thresholds

| Constant          | Value                 | Meaning                                                      |
| ----------------- | --------------------- | ------------------------------------------------------------ |
| Window            | 60 s of frame time    | Measured on the timeline of the recorded frames              |
| Capacity          | 8192 intervals        | Hard memory bound, the oldest interval is dropped first      |
| Accepted interval | 0.25 ms to 5000 ms    | Faster is timer noise, slower is a pause rather than a frame |
| Minimum samples   | 30                    | Below this no statistic is published                         |
| 1% low            | at least 100 frames   | Needs enough frames for the slowest 1%                       |
| 0.1% low          | at least 1000 frames  | Needs enough frames for the slowest 0.1%                     |
| Report interval   | at most once a second | One line on the helper output                                |

For the `n` intervals in the window:

- `frame.fps.avg = 1000 * n / sum(frame_ms)`
- `pXX` is the nearest-rank percentile of the ascending intervals, `ceil(XX / 100 * n)` as an integer division.
- `frame.fps.low1 = 1000 / mean(slowest ceil(n / 100) intervals)`
- `frame.fps.low01 = 1000 / mean(slowest ceil(n / 1000) intervals)`

The windows are bound to the generation of the tracked process. Switching the target application or losing the process
starts a new generation, empties the window and makes the helper publish a reset. Statistics of the previous process
never mix into the new one.

## Helper output

The overlay helper writes one JSON object per line on its standard output. Everything else on the stream is ignored.

```json
{
    "type": "frameStats",
    "generation": 3,
    "at": 1765712345678,
    "samples": 3600,
    "avgMs": 16.7,
    "p50Ms": 16.6,
    "p95Ms": 18.4,
    "p99Ms": 24.9,
    "avgFps": 59.9,
    "low1Fps": 41.2,
    "low01Fps": 33.0
}
```

`low1Fps` and `low01Fps` are omitted until their minimum sample counts are reached. A reset line is
`{"type":"frameStats","generation":4,"reset":true}`.

The shell accepts a line only when it is at most 2048 characters, is valid JSON, carries a safe integer `generation`
that is not lower than the last one seen, and every number is finite and inside its range (intervals up to 5000 ms,
rates up to 100000 FPS, between 1 and 8192 samples). A line that fails any rule is dropped. A reset or a stale reading
(older than 4 seconds) removes the metrics from the sample.

## Local sample metrics

All metrics use the group `system` and are flat keys of the local sample, so the existing history, rollups and series
endpoint of the local node carry them without changes.

| Key                | Unit   | Meaning                                                              |
| ------------------ | ------ | -------------------------------------------------------------------- |
| `frame.time.avg`   | ms     | Mean frame time                                                      |
| `frame.time.p50`   | ms     | Median frame time                                                    |
| `frame.time.p95`   | ms     | 95th percentile frame time                                           |
| `frame.time.p99`   | ms     | 99th percentile frame time                                           |
| `frame.fps.avg`    | FPS    | Average frame rate of the window                                     |
| `frame.fps.low1`   | FPS    | 1% low, absent below 100 frames                                      |
| `frame.fps.low01`  | FPS    | 0.1% low, absent below 1000 frames                                   |
| `frame.samples`    | frames | Number of intervals in the window                                    |
| `throttle.thermal` | level  | 0 none, 1 to 3 increasing thermal or speed limit throttling          |
| `throttle.power`   | state  | 0 no power limit, 1 a low power profile or a frequency cap is active |

The `frame.*` keys are left out of the sample when there is no distribution. The `throttle.*` keys are always present.
When the platform does not report the reason, the value is `null` and the metric carries a `reason` text. The local
history skips `null` values, so a missing source draws nothing instead of a flat line at zero.

A sample holds at most 4096 metrics. Extras that would exceed the bound are dropped.

## Throttling events

The throttle monitor turns every change of a throttling level into a timestamped event
`{ at, kind, level, active, source }` and keeps the newest 100. The chart reads the same changes from the `throttle.*`
series: an interval starts at the first reading above zero and ends at the first reading of zero. A gap in the data
longer than the sample gap, or the end of fresh data, closes an interval. A single reading is drawn with a minimum width
of one second so that short events stay visible.

| Platform | Thermal throttling                                                                 | Power limit                                                                                                               |
| -------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| macOS    | Measured: `thermal-state-change` (nominal 0, fair 1, serious 2, critical 3)        | Missing                                                                                                                   |
| Windows  | Estimated: `speed-limit-change` (100% 0, below 100% 1, below 70% 2, below 40% 3)   | Missing                                                                                                                   |
| Linux    | Measured: `thermal_throttle` core and package counters, held for 10 s after a rise | Measured: ACPI `platform_profile` is `low-power`; otherwise estimated: `scaling_max_freq` below 90% of `cpuinfo_max_freq` |
| Others   | Missing                                                                            | Missing                                                                                                                   |

The Linux files are polled every 2 seconds. Machines without those files report `null` with a reason.

## Surfaces

- HUD: the optional metrics `frametime` (`FRAME`, ms), `low1` (`1% LOW`) and `low01` (`0.1% LOW`) are additive entries of
  the overlay metric list. They show `--` while no distribution exists. The performance settings note that they are not
  measurable on macOS.
- Performance view: for the local node the frame time chart draws the average and the 99th percentile on a millisecond
  axis and the 1% and 0.1% lows on an FPS axis. It is hidden when there is no frame data in the selected range.
- Timeline: the optional `markers` property draws throttling bands on the existing axis for the local node. The look of
  the Timeline without markers is unchanged.

## Manual checks

1. macOS: start a rendering app, enable the HUD with the three new lines and confirm they show `--` while the FPS line
   still works. The performance view shows no frame chart, and the throttling metrics show the thermal state.
2. Windows: run a game or a WebGL demo in the foreground with the HUD showing `FRAME`, `1% LOW` and `0.1% LOW`. After one
   minute the values must be close to the PresentMon summary of the same process. Switch to another window and back and
   confirm the window restarts.
3. Linux X11: the same with an X11 or XWayland application. On native Wayland the lines show `--`.
4. Throttling: put the machine on battery saver or load the CPU until it throttles and confirm that bands appear on the
   Timeline of the local node and end when the limit is lifted.
