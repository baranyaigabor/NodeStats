# nodestats-overlay

Lightweight, click-through, always-on-top performance HUD binary bundled with NodeStats Desktop (`macOS`, `Windows`, and `Linux` X11/XWayland).

## Features

- **Zero idle polling**: Uses `winit` `ControlFlow::Wait` and redraws only when a new frame or configuration arrives (or the OS requests a redraw).
- **Non-intrusive window**: Borderless, focusless, click-through, excluded from Dock/taskbar/pager, and kept above normal windows across workspaces.
- **Software rasterizer**: Renders crisp scaled 8x8 bitmap glyphs (`ASCII` + `°`) via `softbuffer` + `font8x8` with zero GPU context overhead.
- **Automatic lifecycle**: Exits cleanly as soon as `stdin` closes (`EOF`), ensuring no orphaned HUD remains if the parent Electron process exits.

## CLI Flags

| Flag                | Description                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config '<json>'` | Optional initial configuration JSON object applied at startup before reading `stdin`.                                                        |
| `--demo`            | Runs standalone with synthetic cycling metrics every 1 second instead of reading `stdin`. Close or terminate (`Ctrl+C` / `SIGTERM`) to exit. |
| `-h`, `--help`      | Prints usage information and exits.                                                                                                          |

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

### `frame` message

Replaces displayed metric rows and triggers a redraw:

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

- Before the first `frame` arrives (or when `lines` is empty), a `NODESTATS --` placeholder is shown.
- Printable ASCII (`0x20..=0x7E`) and `°` (`U+00B0`) are supported; unsupported characters render as `?`.

## Development

```bash
# Run unit tests
cargo test --locked --manifest-path desktop/overlay/Cargo.toml

# Build optimized release binary
cargo build --locked --release --manifest-path desktop/overlay/Cargo.toml --target-dir desktop/overlay/target

# Preview visually without Electron
desktop/overlay/target/release/nodestats-overlay --demo
```
