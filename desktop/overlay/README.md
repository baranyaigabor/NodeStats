# nodestats-overlay

Lightweight, click-through, always-on-top performance HUD binary bundled with NodeStats Desktop (macOS, Windows, Linux X11/XWayland and native Wayland).

## Features

- **Event-driven HUD**: The overlay rasterizes when its readings or appearance change. Native Wayland uses compositor events for focus, placement and output changes. Selected-app RAM updates at most once per second.
- **Non-intrusive window**: Borderless, focusless, click-through, excluded from Dock/taskbar/pager, and kept above normal windows across workspaces.
- **Software rasterizer**: Uses the shared HUD renderer on every platform. The native Wayland HUD updates reusable shared-memory buffers.
- **Automatic lifecycle**: Exits cleanly as soon as `stdin` closes (`EOF`), ensuring no orphaned HUD remains if the parent Electron process exits.
- **App targeting**: The selected app controls HUD visibility and monitor placement. RAM rows show the foreground process's memory and its share of total system RAM. All applications mode shows system RAM.

## Frame-rate sources

| Platform                  | FPS                                                                        | Estimated FPS (`FPS~`)                                       |
| ------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| macOS                     | PID-matched Metal HUD readings                                             | ScreenCaptureKit window updates with Screen Recording access |
| Windows                   | Displayed frames for the foreground PID from the bundled PresentMon helper | —                                                            |
| Linux X11/XWayland        | X11 Present completions from the focused client window                     | XDamage window updates                                       |
| Linux native Wayland apps | —                                                                          | —                                                            |

FPS shows `--` when no supported frame data is available. The separate Display refresh rate metric shows the current monitor rate in Hz. Windows capture uses the user's current ETW access and does not request elevation.

## Frame statistics

The optional HUD lines `frametime`, `low1` and `low01` show the latest frame time in milliseconds, the 1% low and the 0.1% low frame rate. They need one real interval per presented frame, so they are available for Windows PresentMon captures and Linux X11 Present captures. Estimated sources (XDamage, ScreenCaptureKit) and macOS Metal readings never produce a distribution and the lines show `--`. The window covers the last 60 seconds and at most 8192 frames, requires 30 frames for any value, 100 for the 1% low and 1000 for the 0.1% low, and restarts when the selected application changes. The formulas and thresholds are specified in `docs/spec/frametime.md`.

## Native Wayland support

| Session                                                       | Overlay                    | App targeting and RAM                                                                              |
| ------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------- |
| Sway                                                          | Native layer-shell overlay | Sway IPC supplies the focused app, PID and output                                                  |
| KDE Plasma                                                    | Native layer-shell overlay | KWin supplies the focused app, PID and placement when its window-management interface is available |
| Other compositors with layer-shell and only a Wayland display | Native layer-shell overlay | All applications mode                                                                              |
| Other compositors with an X11 display                         | X11 or XWayland overlay    | X11 or XWayland apps                                                                               |

The Debian package declares the helper's KWin window-management interface for Plasma versions that require desktop-entry authorization. AppImage support for app targeting depends on the compositor advertising that interface to the helper. GNOME can use the XWayland backend when an X11 display is available.

The native surface uses a transparent input region and a compositor-assigned layer. Its configured opacity stays fixed while the pointer is over it. The HUD uses the selected process's resident RAM and shows display Hz when the compositor reports a refresh rate. Frame capture remains available for supported XWayland apps.

## CLI Flags

| Flag                | Description                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--config '<json>'` | Optional initial configuration JSON object applied at startup before reading `stdin`.                                |
| `--demo`            | Runs standalone with synthetic cycling metrics instead of reading `stdin`. Terminate (`Ctrl+C` / `SIGTERM`) to exit. |
| `--capabilities`    | Prints Linux HUD support, native Wayland and app targeting capability flags as JSON.                                 |
| `--list-apps`       | Prints a JSON object mapping currently selectable app identifiers to display names.                                  |
| `-h`, `--help`      | Prints usage information and exits.                                                                                  |

## Stdin Protocol (UTF-8 JSON Lines)

In normal mode, `nodestats-overlay` reads newline-delimited JSON objects from `stdin`. Unknown fields and malformed lines are ignored.

### `config` message

Updates HUD placement and appearance immediately:

```json
{ "type": "config", "position": "top-left", "size": "Standard", "color": "green", "layout": "vertical", "opacity": 80 }
```

- `position`: `"top-left"` | `"top-right"` | `"bottom-left"` | `"bottom-right"` (default `"top-left"`)
- `size`: `"Compact"` | `"Standard"` | `"Large"` (default `"Standard"`)
- `color`: `"green"` | `"white"` | `"yellow"` | `"cyan"` | `"orange"` (default `"green"`)
- `layout`: `"vertical"` | `"horizontal"` (default `"vertical"`)
- `opacity`: integer `30..=100` percent (default `80`)

### `application` message

`{"type":"application","application":"…"}` uses an identifier from `--list-apps`. An empty string selects All applications.

### `frame` message

Updates the displayed metric rows:

```json
{
    "type": "frame",
    "lines": [
        { "label": "FPS", "value": "120", "unit": "" },
        { "label": "CPU", "value": "34", "unit": "%" },
        { "label": "TEMP", "value": "62", "unit": "°C" }
    ]
}
```

- The HUD stays hidden while `lines` is empty or the selected app is in the background.
- On macOS an optional `metalFps` object contains the frame rate `value`, reporting process `pid`, and timestamp `at` in Unix milliseconds. The HUD uses it only for the foreground process and for up to three seconds after the reading. When matching data is unavailable, the FPS row uses window frame capture if permission is granted.
- Printable ASCII (`0x20..=0x7E`) and `°` (`U+00B0`) are supported; unsupported characters render as `?`.

## Stdout Protocol (UTF-8 JSON Lines)

The helper writes at most one statistics line per second on `stdout` while a frame source with real intervals is active. Consumers ignore any other line. The informational flags such as `--capabilities` print their own output and exit.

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

- `generation` increases whenever the tracked application changes; consumers ignore lines of older generations.
- `low1Fps` and `low01Fps` are omitted until their minimum frame counts are reached.
- `{"type":"frameStats","generation":4,"reset":true}` tells the consumer to drop the previous statistics.

## Development

```bash
# Run unit tests
cargo test --locked --manifest-path desktop/overlay/Cargo.toml

# Build optimized release binary
cargo build --locked --release --manifest-path desktop/overlay/Cargo.toml --target-dir desktop/overlay/target

# Preview visually without Electron
desktop/overlay/target/release/nodestats-overlay --demo
```
