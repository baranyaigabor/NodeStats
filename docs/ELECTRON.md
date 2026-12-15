# NodeStats desktop

NodeStats uses the NextStack Electron package for macOS, Windows and Linux.
The desktop app runs the same workspace and profile UI as the web app. Log in
or create an account with any OAuth provider enabled on the server. NodeStats
opens the system browser for the provider sign-in, then asks you to authorize
the app and choose **Open app**. Pick **Use browser session** if you're already
signed in to NodeStats in your browser. Email sign-in uses the hosted form and
its email verification step. The browser returns a single-use PKCE code to
NodeStats, and the desktop stores its session through the system keychain.
Linux needs an available Secret Service or KWallet keychain.

## Run locally

Install Rust alongside the repository's Node and pnpm versions. The local
desktop build reads the development web URL and scheme from the same
configuration as the development backend. In an existing local `.env`, set:

```dotenv
DEV_NATIVE_AUTH_ENABLED=true
DEV_NATIVE_APP_SCHEME=nodestats-local
DEV_NATIVE_TRUSTED_ORIGINS=app://localhost
```

```sh
node infrastructure/compose.mjs development up --detach --no-deps --wait backend
ELECTRON_BUNDLE_ID=hu.nodestats.local pnpm electron:package --development
```

Open the packaged application in `desktop/out/` to test the browser callback.
On Linux, install the DEB or use a desktop-integrated AppImage to register
the scheme.

## Monitor from the desktop

**This machine** in the sidebar reads live metrics and history directly from
the desktop collector. It works before sign-in and when the server is
unreachable. Local history retains 24 hours of samples and up to 30 days of
minute summaries. To pause local telemetry, switch off collection in
**Desktop settings**.

After sign-in, the desktop app automatically pairs the machine for account
reporting and reuses that pairing across relaunches. Reporting resumes with
fresh samples when the server is reachable. Signing out stops account reporting.
Use **Connect node** to pair a remote collector by code.

In **Desktop settings**, pick a featured node and toggle CPU, GPU and RAM.
Favorite nodes appear just after the featured node in the quick panel and tray.
macOS shows the enabled values next to the NodeStats icon. Click the icon
to open the compact live panel. On all three platforms, **Command/Ctrl + Shift

- N** opens the panel. Disable the shortcut in **Desktop settings** if
  another application uses it. On Wayland, the desktop must support the global
  shortcuts portal.

When signed in, **Notifications** are enabled by default. NodeStats reports previously live
nodes that go offline, and CPU, GPU or RAM at or above 90% for at least 30
seconds. Change the threshold or disable either alert in **Desktop settings**.
An overload alert fires once per episode and rearms when its reading falls
five percentage points below the configured threshold. Clicking a node alert
opens that node in the workspace. On macOS, use the packaged app and allow
NodeStats in System Settings under **Notifications**. Local packages use an
ad-hoc signature when a Developer ID signing identity is unavailable.

Use the bell to the right of **Profile** to see undismissed notifications.
Selecting a card opens its node. Use the close button on a card or **Clear all**
in the panel to dismiss notifications and keep their monitoring history.

In **Settings → Notifications**, configure optional delivery to Discord,
Telegram, Slack or an SMTP email address. Each enabled channel lists its nodes.
Uncheck a node to stop copies for that channel. Existing and newly paired nodes
are included by default. For Slack, paste an Incoming Webhook URL for the
destination channel and use **Send test** to check delivery. Desktop destinations and selections are stored on
this device and used while you’re signed in and the app is running.

Closing the workspace leaves NodeStats running and checking for alerts.
Reopen it from the app launcher, quick panel or tray. **Quit NodeStats**
stops alert checks and local collection. The current backend returns a compact
summary for all account nodes. With an older backend, utilization and overload
checks cover up to six live nodes. Offline checks work for all nodes.

### Tray and quick panel

The tray icon opens the quick panel on every platform. The panel is the same
window everywhere. Only the icon and its position differ.

| Platform | Icon                                                                                                 | Panel position                                                                                            |
| -------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| macOS    | Template icon with the selected readings in the menu bar.                                            | Below the icon, centered under it.                                                                        |
| Windows  | Three live bars for CPU, GPU and memory, tinted by load, with a badge when data is stale or offline. | Above the taskbar next to the icon. It follows the taskbar on any edge, on any display and DPI scale.     |
| Linux    | Static icon, shown when a StatusNotifier host is running.                                            | Docked to the taskbar edge near the click, or in the lower right corner of the display under the pointer. |

The Windows icon is rendered in the main process for the exact DPI scale of the
display that holds the tray and is cached per size and state, so a steady
reading does not redraw it. The tooltip lists the featured node and the
selected readings. The panel position is computed in DIPs from the display work
area, so a moved, resized or auto-hidden taskbar and a secondary display place
the panel on screen, never under the taskbar.

On Linux, GNOME does not ship a tray. Install and enable the **AppIndicator and
KStatusNotifierItem Support** extension (`gnome-shell-extension-appindicator`)
to see the icon. NodeStats checks for a StatusNotifier host without blocking
startup. Without a host the app stays reachable:

- Closing the workspace minimizes it instead of hiding it in a missing tray.
- **NodeStats → Open Quick Panel** in the application menu and the global
  shortcut open the panel.
- **Desktop settings → Open quick panel** opens it and explains the missing
  host.

While the quick panel is hidden, its page stops rendering, polling and chart
work. The main process keeps computing the icon and alert state. When the panel
opens it receives one fresh snapshot immediately, and the workspace refreshes
the node list so the first frame is never stale.

#### Node cards, signals and pins

Each node card has a chevron on the right. Click the chevron to open the card
without leaving the panel. Click the node name to open that node in the
workspace instead. The workspace opens on the node of the right account even
when it was closed or showing another page. A link that carries another
account is ignored.

An open card shows the three busiest processes, ordered by CPU or by memory,
the workload state, the temperature and the network rate as `down/up`.

- **Kill** on a process and **Restart** on a failed or unhealthy container ask
  for an inline confirmation in the card before anything is sent, and call the
  same endpoints as the Task Manager and the workload menu. Both are disabled with a reason when the node is
  read-only, does not support the action, or its data is stale.
- Details load when a card opens and refresh while it stays open. Closing the
  card, opening another one or hiding the panel stops the requests. Reopening
  the panel shows fresh data at once, never the last open card's old state.

The top bar shows the readings chosen in **Desktop settings** (CPU, GPU, RAM,
Net, Watt and Temp). Percent readings use the warning color from 85% and the critical color from 90%.
Temperature uses them from 80 °C and 90 °C. Watt and network rates keep the
neutral color. A red dot in the header marks alerts that are firing on this
device or on your account, and an offline node reads `Offline · 5m ago` from its last report.

The footer holds the Mini HUD switch, which turns the Performance Monitor HUD on
and off like the tray menu does, and a pin list. Pin up to three nodes per
account with the **Pin** button in each row. With pins the list shows only the
pinned nodes until you choose **Show all**, and they appear in pin order. Pins
of a deleted node are removed, and pins of an offline node stay. Settings saved
with the single featured node migrate to the pin list once and keep working
with older versions.

**Snooze 1h** in the footer snoozes the alerts of the node whose card is open
for one hour, or all alerts when no card is open. The same action exists as **Snooze alerts for 1 hour** in
the tray menu and in the command palette (**Resume alerts** ends it). Each snooze
is saved on this device and, when server evaluation is on, on the account
through `POST /monitor/alerts/mutes/quick`, so the server stops delivering the
same incidents. The panel confirms the result for a few seconds, or says why the
snooze was not saved. This machine before pairing only gets a device snooze.

### Live updates

While you are signed in the workspace follows `GET /monitor/summary-feed`, a
Server-Sent Events stream of your node summaries and firing alerts, instead of
polling every few seconds. If the stream is unavailable, refused or interrupted
the panel falls back to the summary API without any visible change, and it asks
for a fresh snapshot whenever it reconnects. The red dot in the panel header also
shows alerts that the server evaluates for your account. The protocol, limits and
fallbacks are in `docs/spec/tray-feed.md`.

### Performance Monitor HUD

The HUD is the existing Performance Monitor overlay. Turn it on or off from the
tray menu (**Show Performance Monitor** and **Hide Performance Monitor**), from
the application menu on Windows and Linux, or from **Performance Monitor** in
the workspace. There is one HUD window. The tray menu and the application menu
both list its position presets, so it can always be moved or turned off even
when the workspace is closed.

The choice persists. NodeStats stores the visibility and position in
`overlay-preferences.json` in the user data folder, restores them at the next
launch and keeps them when you sign out. Quitting NodeStats keeps the HUD
enabled so it returns on the next start.

**Above taskbar** is available on Windows only. It places the HUD in the
bottom-right corner of the monitor work area and follows the taskbar when it
moves or changes size. Other platforms offer the four corners.

The HUD never takes mouse input. Clicks pass through to the windows below it on
macOS, Windows and X11. On Wayland the overlay uses an empty input region where
the compositor supports it. When the pointer hovers over the HUD it fades to
10% opacity so the content below stays readable.

### Manual verification

Run these checks with a development package (`pnpm electron:package --development`) on each platform.
Automated tests cover the placement math, icon rendering, tray state changes,
panel suspend and resume, and HUD persistence. They cannot exercise a real
taskbar, tray host or display.

**All platforms (quick panel)**

1. Open the chevron of a live node. The top three processes, the workload, the temperature and `down/up` appear. Click it again and the card collapses.
2. Click **Kill** on a user process and **Restart** on a stopped container. Each asks for confirmation inside the card. On a read-only node both are disabled with a reason.
3. Hide the panel with a card open. No details requests follow. Open it again and the card shows fresh values.
4. Close the workspace window, then click a node name. The workspace opens on that node. Repeat with another route open.
5. Stop a paired node. Its row reads `Offline · Xm ago`. Delete a pinned node from the account and reopen the panel. The pin is gone.
6. Pin three nodes and check that a fourth cannot be pinned. Toggle **Mini HUD** and confirm that the HUD follows the tray menu.
7. Click **Snooze 1h** with a card open and again with all cards closed. A notice confirms each result, and **Resume alerts** in the command palette ends the snooze.
8. Keep the workspace network log open. After the first snapshot there is one open `summary-feed` request and no repeated `tree` request. Turn the network off for a minute: the panel keeps its nodes, then recovers with a fresh snapshot.

**macOS**

1. Click the menu bar icon. The panel opens centered below it and closes when you click elsewhere.
2. Repeat on a secondary display and with the menu bar icon near the screen edge. The panel stays on screen.
3. Hide the panel, wait a minute, and open it. The first frame shows current readings.
4. Choose **Show Performance Monitor** in the tray menu, quit and relaunch. The HUD returns at the same position.
5. Click through the HUD onto a window below it. The click reaches the window.

**Windows**

1. At 100% and 200% display scale, check that the icon bars stay sharp and match the readings.
2. Click the icon with the taskbar at the bottom, left, right and top. The panel opens next to the icon, above the taskbar.
3. Move the taskbar to a secondary display and enable auto-hide. The panel still opens fully on screen.
4. Sign out. The bars clear and the tooltip reads only NodeStats. With no new snapshot for two minutes, a badge marks the readings as stale.
5. Show the HUD from the tray menu and choose **Above taskbar**. Move the taskbar to each edge and to a secondary display. The HUD follows and never sits under the taskbar. Drag a window to the secondary display with the HUD target and check that the HUD joins it.
6. Relaunch the app. The HUD returns with the same position. Hide it from the tray menu, relaunch again, and check that it stays off.
7. Click through the HUD onto a window below it. The click reaches the window. With the HUD in front of a full screen window, **Hide Performance Monitor** in the tray menu still removes it.

**Linux**

1. On GNOME without the AppIndicator extension, start the app. The workspace opens, **Desktop settings** explains the missing host, and **Open quick panel**, the application menu and the shortcut open the panel.
2. Close the workspace. It minimizes instead of disappearing.
3. Enable the extension and restart. The tray icon appears and opens the panel.
4. Toggle the HUD from the tray menu, relaunch, and confirm that visibility and position persist.
5. Click through the HUD onto a window below it. The click reaches the window.

### Web workspace

The web workspace shares the bell, alert rules, node views and quick panel with
the desktop app. Browser push is off. While a signed-in workspace is open,
in-app alerts can also send copies through the web account's Discord, Telegram, Slack
or email settings. Web email uses your verified account address. Open the quick
panel from the navigation bar or use its shortcut while the browser tab is active.

In **Settings → This machine**, choose a node already paired with your account.
The browser displays readings reported by that node. Run the collector on
the host for live readings and use the desktop app for offline local collection.

### Task Manager

Open **Task Manager** on **This machine** to view CPU and memory by process,
including while offline. To manage this machine from another device, turn on
**Enable remote Task Manager** in **Desktop Settings → This machine**.
Force quit requires confirmation and applies to eligible processes owned by
the collector's OS user.

### Metal app frame rate on macOS

The GPU sensor list shows **Metal app FPS** when an app emits frame data through
Apple's Metal Performance HUD. Launch the executable you want to measure with
Metal HUD logging enabled.

```sh
MTL_HUD_ENABLED=1 MTL_HUD_LOG_ENABLED=1 /path/to/App.app/Contents/MacOS/App
```

NodeStats reports the most recent FPS sample from a logging Metal app. It
uploads the FPS value with the node's metrics and discards the source log data.

### Comparison links and snapshot export

`nodestats://compare?t=<nodes>&from=<UTC>&to=<UTC>&ch=<channel>&u=<account>` opens the comparison page with the same
selection, fixed window, channel and account that the web link `/compare?...` carries. The desktop shell accepts only
the comparison parameters, each once, within 2048 characters and without credentials, a path or a fragment. The page
validates every value again. It compares `u` with the signed-in account and loads nothing for another account.
Links that arrive while the app is starting or closed wait until the window is ready.

**Export snapshot** on the comparison page opens the native save dialog in the desktop app and writes the ZIP archive
to the chosen path with owner-only permissions. Only files named `nodestats-snapshot-<UTC stamp>.zip` that start with a
ZIP header and stay within 65 MiB are accepted. Cancelling the dialog keeps the export dialog open. The web app still
downloads the archive in the browser.

### Frame time statistics and throttling

On Windows and on Linux X11, the HUD can show **Frame time**, **1% low FPS** and **0.1% low FPS**. They are computed
from real presented frame intervals of the foreground app over the last minute and stay on this machine. The local
performance view draws them as a frame time chart, and the local Timeline marks the periods when the system throttled
the processor. macOS does not provide frame intervals, so the lines show `--` there. The formulas, thresholds and the
measured, estimated or missing status of every platform are in `docs/spec/frametime.md`.

Frames are captured only while the HUD runs and shows **FPS** or one of the frame time lines. While no frame time is
recorded, the frame time card of this machine says what is missing: enable the HUD, add FPS or Frame time to it, or
wait for the foreground application to present frames. On macOS the card stays hidden because frame intervals cannot
be measured.

### Sections of this machine

The local collector reports the hardware and host sections (`cpuTopology`, `memoryBreakdown`, `osLimits`,
`gpuDetails`, `appleSilicon`, `power`, `powerSources`, `failedServices` and the others the agent registers) on the
lines it writes next to each sample, and only on the lines where a section is due. The desktop shell keeps the latest
value of every section and hands all of them to the app as `sections` of the local snapshot (`localSnapshot()`), so the
host panels of this machine work without an account and without a server. A section name is a short camel case word,
one section is at most 256 KiB, at most 64 sections are kept and the whole set stays under 2 MiB. A field that breaks a
bound is ignored and the previous value of that section is kept. Stopping the collector forgets the sections. The
snapshot has no `sections` field until the first section arrives.

### Backend outages and the signed in account

The desktop shell verifies the stored session against `GET /auth/get-session` before it acts for an account and then
at most once a minute. A session the server refuses (401, 403, any other client error, an empty answer or an expired
session) ends the account at once. When the server only cannot answer (network failure, timeout, 408, 425, 429, 5xx,
or an answer that is not JSON) the shell keeps the last verified account for a grace period of five minutes, counted
from the last successful check and never beyond the expiry the server reported. During the grace period the shell
retries every ten seconds, the tray and the quick panel keep every node and show the state as stale (the tray menu
reads "Could not refresh nodes", the Windows and Linux icon turns to its stale look and the panel says "Could not
refresh nodes."), and the first successful check clears it. After the grace period, or when no account was verified in
this run, the shell signs the account out: it unpairs the account collector, switches the local workload management
off, and publishes only this machine with the failure marker. The stored session is kept, so the shell verifies it
again about ten seconds after the backend answers (a request that hung needs its ten second timeout first). The
renderer keeps its own session through an outage because its client only drops the session on a 401.

The shell remembers the last valid account collector request and the last valid local workload management request of
the signed in account. When the server verifies the same account again after the shell signed it out, the shell plays
both requests again, so the account collector is paired again and the local workload management is switched back on
about ten seconds after the backend answers, without a restart. A request that the renderer sends in the meantime
wins over the replay. The memory is dropped when a different account is verified, when a session is stored (a login)
or removed (a logout), and when the renderer unpairs the collector.

## Build and deploy

Set these values in the production backend environment and restart that backend.
Use the same app scheme in the release build.

```dotenv
NATIVE_AUTH_ENABLED=true
NATIVE_APP_SCHEME=nodestats
NATIVE_TRUSTED_ORIGINS=app://localhost
```

The `APP_URL` hosts website authorization. The optional build-time
`NATIVE_API_URL` is the HTTPS API ending in `/api`, and defaults to
`APP_URL/api`. The native client uses NodeStats bearer sessions and the included
collector uses its own per-installation device credential. If the web domain
requires a Cloudflare Access browser cookie, a native-client-accessible HTTPS
API route to the same backend is required. Keep NodeStats authentication active
on that route and leave the browser access policy in place. An embedded
Cloudflare service credential would be distributed to every installer and
must never be used for this purpose.

For this deployment, set `CLOUDFLARE_NATIVE_API_DOMAIN=api.nodestats.hu` and
build the desktop app with `NATIVE_API_URL=https://api.nodestats.hu/api`.
Leave `APP_URL=https://nodestats.hu` for website sign-in. On macOS, Windows,
and Linux, the desktop app opens the provider in the system browser. The
provider returns to the public API callback, and NodeStats brings the desktop
window forward to enter the emailed code. The NodeStats website is outside this
flow. Register `https://api.nodestats.hu/api/auth/callback/<provider>`
for Apple, Google, and Microsoft in their provider consoles. Keep the existing
website callback registrations. GitHub OAuth Apps have a single callback URL.
Create a separate GitHub OAuth App with
`https://api.nodestats.hu/api/auth/callback/github` as its callback, then set
`GITHUB_DESKTOP_CLIENT_ID` and `GITHUB_DESKTOP_CLIENT_SECRET` on the backend
alongside the existing GitHub website credentials. Keep the backend and desktop
build on the same native API origin.

The tunnel directs the API hostname to the internal Nginx listener on port 8083.
That listener exposes the desktop routes and accepts native authentication and
node credentials through the existing backend. It forwards OAuth state cookies
only on the provider callback and email challenge cookies on the OTP endpoints.

The release workflow builds installers for Apple silicon and Intel, Windows x64
and ARM64, and Linux x64 and ARM64. It separately archives the Linux collector
for each architecture and copies the verified artifacts and SHA-256 checksums
into the NextStack frontend image. Use that image's digest when deploying.
For local builds, copy the named artifacts into `frontend/public/downloads/`
and set `NEXT_PUBLIC_NODESTATS_DOWNLOADS=true` before building the frontend. Set
`NEXT_PUBLIC_NODESTATS_CLI_VERSION` to the published agent version so the downloads
page shows it.

The CI installer workflow accepts optional signing secrets
`MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `WIN_CSC_LINK` and
`WIN_CSC_KEY_PASSWORD`. Configure release signing and notarization before
distributing installers. See [Releases](./RELEASES.md) for the Docker deploy.

### Release installers from one Mac

`node infrastructure/desktop-release.mjs` builds the six installers of a manual release on a macOS arm64 machine:
macOS arm64 and x64 DMG, Windows x64 and ARM64 NSIS installer, and Linux x64 and ARM64 tar.gz. It prepares the native
renderer once, then cross compiles the collector and the overlay for every target, produces the bundled `smartctl`,
packs the installer with electron-builder and writes `nodestats-desktop-<version>-SHA256SUMS.txt` next to them.

```sh
env -i HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" PATH="$HOME/.cargo/bin:$PATH" \
  node infrastructure/desktop-release.mjs --env-file build.env --output ../installers
```

`--target NAME` (repeatable) limits the run, for example `--target macos-arm64`, and `--skip-prepare` reuses the
renderer and settings of an earlier run. The file named by `--env-file` holds `KEY=value` lines with the public build
settings (`APP_ID`, `APP_NAME`, `APP_VERSION`, `APP_URL`, `NATIVE_API_URL`, `NATIVE_APP_SCHEME`, `ELECTRON_BUNDLE_ID`
and the optional `ELECTRON_MAINTAINER` and `NODESTATS_UPDATE_PUBLIC_KEY`). Never put secrets in it.

The identity decides what an update keeps. The desktop stores its data in `<appData>/<APP_ID>`, so an installer
only continues the sign-in and the local history of an installed app when `APP_ID` and `ELECTRON_BUNDLE_ID` are the
values of that app. Read them from `.generated/config.json` inside its `resources/app.asar`.

Prerequisites on the build machine: the Rust targets `aarch64-apple-darwin`, `x86_64-apple-darwin`,
`x86_64-pc-windows-gnu`, `aarch64-pc-windows-gnullvm`, `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`,
`cargo-zigbuild` with `zig` for the Linux and Windows ARM64 binaries, `mingw-w64` for the Windows x64 linker and the
Xcode command line tools. The Windows `smartctl.exe` is unpacked from the pinned upstream installer with the 7-Zip
that electron-builder caches (`NODESTATS_7ZIP` overrides it). Every download is verified against a pinned SHA-256.
Cargo output goes to `~/.cache/nodestats-targets/desktop-release` (`NODESTATS_DESKTOP_RELEASE_TARGET_DIR`).

The installers are not code signed. The macOS bundle gets an ad hoc signature. Windows shows SmartScreen warnings. The
Linux archive needs `chrome-sandbox` to be owned by root with mode `4755`, or unprivileged user namespaces.

#### Audit of the Windows installers

The NSIS installer unpacks its application payload, a 7z archive, with an old extractor. It skips every file that is
packed with a filter it does not know, and it still exits with zero. electron-builder 26.15.3 packs with 7-Zip 24,
which applies the ARM64 filter to the ARM64 executables, so the `0.3.0` ARM64 installer installed 73 files (102 MiB)
instead of 82 files (392 MiB) without `NodeStats.exe`, the Electron libraries and the collector.

`desktop/nsis-archive.cjs` pins the filter of the payload to `BCJ` for every Windows build, whichever script starts
electron-builder (electron-builder 26.15.6 pins the same filter by itself). `node infrastructure/desktop-release.mjs`
then reads the 7z header inside every Windows installer it builds, with a small LZMA decoder and without extracting
anything, and stops the release when the application executable, `resources/app.asar`, the collector, the overlay,
`PresentMon.exe` or `smartctl.exe` is missing, when the payload unpacks to less than 250 MiB, or when a file uses a
coder other than Copy, LZMA, LZMA2, BCJ and BCJ2. The same audit works on any installer:

```sh
node infrastructure/windows-installer-audit.mjs --executable NodeStats.exe installers/nodestats-desktop-<version>-windows-arm64.exe
```

The audit does not replace a real installation. Install the installer silently into a throwaway directory
(`NodeStats.exe /S /D=C:\path\to\install`) with a throwaway `APP_ID` and `APP_NAME` before a release, compare the file
list with the payload, and uninstall it again. A throwaway name matters: the installer closes a running app of the
same executable name.

#### Architecture audit of the macOS installers

macOS 26 and later warn about every app that runs through Rosetta 2 (`App Update Required`), and macOS 28 does not
open such apps at all. The release therefore keeps each macOS installer of exactly one architecture, and the Apple
silicon installer holds no Intel code.

`node infrastructure/desktop-release.mjs` audits every macOS DMG right after electron-builder packs it and stops the
release when a Mach-O file, a native module inside `app.asar` included, is not built for the architecture of the
target. The audit reads the Mach-O headers and runs nothing. A universal binary in a single architecture package is
rejected too. The same audit works on any package or installed app:

```sh
node infrastructure/macos-package-audit.mjs --arch arm64 installers/nodestats-desktop-<version>-macos-arm64.dmg
node infrastructure/macos-package-audit.mjs --arch arm64 /Applications/NodeStats.app
```

Never run a binary of the Intel installer on an Apple silicon Mac to check it. Rosetta 2 translates the process and
macOS raises the same notification for the bundle that contains it, even when the app is only mounted from a disk
image. Inspect Intel packages with the audit, `lipo -archs` or `file`, or on an Intel machine.

An Intel build that Rosetta 2 translates on an Apple silicon Mac (or Windows on Arm emulates) still checks the update
feed for its native installer. `app.runningUnderARM64Translation` makes the updater offer the arm64 installer, also
when the feed has the version that is already installed, so the installation moves to native code with one
confirmation. The Downloads page lists the Apple silicon installer first.
