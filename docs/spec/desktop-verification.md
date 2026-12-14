# Desktop verification on real platforms

This document records how the tray, the quick panel and the Performance Monitor HUD (spec 1.1, 1.2 and 5.3) were
verified on real operating systems, what was seen, what could not be verified and which checks a person still has to
do. The screenshots live outside the repository in the WP22 evidence folder, one sub folder per platform.

## Environments

| Platform                    | Machine                                                                   | App under test                                                 |
| --------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| macOS (Apple Silicon)       | The development Mac, Electron 44 started from the worktree                | Unpackaged desktop app with its local collector                |
| Debian 13 (arm64, Cinnamon) | VMware VM, 1920 x 1080, X11 session, Electron started with `--no-sandbox` | Unpacked `linux-arm64` build, overlay built natively in the VM |
| Windows 11 ARM64            | VMware VM, 200 percent display scale (also switched to 100 percent)       | Unpacked `win32-x64` build running under the ARM64 emulation   |

All three apps talked to one local backend (native PostgreSQL, Redis in a container, an SMTP sink for the login
codes) on a port block reserved for the run. The backend was reachable from the VMs through an SSH reverse tunnel, so
nothing was opened on the LAN. Two accounts were seeded. A keep-alive loop wrote samples for several fake nodes, so the
fleet looked alive, and a script changed single node states through the API for the live update checks.

Input in the guests was real input: XTEST events on Debian and absolute `mouse_event` moves on Windows, so hover
tooltips, tray clicks and click-through behave as for a person. The renderer and the main process were only inspected
(Chrome DevTools Protocol) or used to read state and to inject a session, never to fake a click on the tray.

## Results

`Yes` means verified with a screenshot or a measured value. `Partly` means a part of the check was seen, the note says
which. `No` means a defect was found, see the findings. `n/v` means not verified, see the list below. `n/a` means the
check does not exist on that platform. Windows was checked at 200 percent display scale and the tray icon, the tooltip
and the docked panel were checked again at 100 percent.

| Check                                                        | macOS  | Debian | Windows |
| ------------------------------------------------------------ | ------ | ------ | ------- |
| Tray icon and tooltip render, 100 and 200 percent            | n/v    | Partly | Yes     |
| Docked panel placement against the tray anchor and work area | n/v    | Partly | Yes     |
| Mini HUD toggle and pin toggles in the panel                 | n/v    | Yes    | Yes     |
| Panel idle behavior (no detail requests while closed)        | n/v    | Partly | Yes     |
| `nodestats://` workspace deep link, own and foreign account  | Yes    | Yes    | Yes     |
| `nodestats://compare` deep link, own and foreign account     | Yes    | Yes    | Yes     |
| Command palette shortcut                                     | n/v    | Yes    | Yes     |
| Snooze for one hour                                          | n/v    | Yes    | Yes     |
| Light Feed live update (CPU change, offline, back live)      | n/v    | Yes    | Yes     |
| HUD click-through onto the window below                      | n/v    | Yes    | Yes     |
| HUD move (position change) and disable                       | n/v    | Yes    | Yes     |
| Missing tray host, quick panel from the main window          | n/a    | Yes    | n/a     |
| Stale state, backend stopped and restarted                   | Partly | Partly | Partly  |
| Logout clears the panel                                      | n/v    | Yes    | Yes     |
| Compare export, native save and saved ZIP                    | Partly | Yes    | Yes     |

Notes on the partial results:

- macOS: the stale state was checked on the real Electron app against a stub backend that only answers
  `GET /auth/get-session`. The tray state the shell published was traced through a backend that answered 503, hung,
  was stopped, answered 403 and came back: it stayed stale for the five minute grace period, signed out after it and
  recovered within ten seconds. The quick panel text itself was not read, because the panel hides as soon as the app is
  not the frontmost application and cannot be held open from a script.
- Debian and Windows: the stale state was checked again on the real Electron app (Debian 13 arm64 under Cinnamon,
  Windows 11 arm64 in the interactive console session) against the same stub backend, with the same shell code as on
  the Mac. A backend that answered 503, hung, answered an empty session, answered 403, and was stopped and restarted
  gave the same timings on both systems: stale 60 seconds after the last successful check, the sign-out exactly 300
  seconds after it, the refusal at the next check, and the recovery 2 to 11 seconds after the backend answered (the
  longest after a hung request, which needs its ten second timeout first). The quick panel text was read through the
  DevTools protocol and said "Could not refresh nodes." while the state was stale and after the grace period; on
  Windows the docked panel was also seen on the desktop. The look of the stale tray icon was not inspected on either
  system (the Windows icon sits in the overflow flyout, the Debian session was locked by the screensaver), only the
  state the shell published for it.
- Debian and Windows, replay of the account requests: with the account collector paired and the local workload
  management on, a sign-out by a 403 and by the end of the grace period was followed by the recovery of the backend.
  Within 6 to 10 seconds the shell played the remembered collector request and the local workload request again on both
  systems, and the collector status named the account again. The pairing itself ended in the stub's 404 for the pairing
  endpoint, which the stub does not implement.
- Debian and Windows, local sections: the real collector binaries (`nodestats 0.2.5` for Linux arm64 and the Windows
  arm64 agent, copied from other workers' builds) filled `LocalSnapshot.sections` with 15 sections of at most 1 KiB each
  on both systems.
- Debian: the tray icon, the tooltip and the panel were checked at the native scale and, for the 200 percent case, with
  a scale factor of 2 forced on the Electron app only (`--force-device-scale-factor=2`), because the Cinnamon settings
  daemon that publishes the desktop scale does not run in this VM session. That checks the app, not the desktop. The
  panel idle behavior was only seen as hide on blur and show on demand, the request counts were measured on Windows.
- macOS compare export: the save dialog could not be driven, so the dialog was stubbed and the real save handler ran. It
  wrote the file with mode `0600` and rejected path traversal and content that is not a ZIP.

## What the screenshots show

- Windows 11 puts a new tray icon into the overflow flyout. The icon only reaches the taskbar after it is promoted in
  the notification area settings, which was done through the per user `NotifyIconSettings` registry key and reverted.
- The Windows tooltip shows the featured node and its metrics. At 100 percent it wraps to a second line because the
  shell tooltip is narrower than at 200 percent. Both are legible.
- The docked panel sits above the taskbar at the tray anchor, inside the work area, at 100 and 200 percent. The panel
  scrolls when more nodes are listed than fit.
- The HUD lets clicks through to the window below: a click on the HUD area opened the File menu of the NodeStats window
  behind it on Debian and on Windows. The HUD position can be moved (corner presets, `above-taskbar` on Windows) and the
  HUD can be switched off, after which the overlay process is gone.
- When the HUD is off the performance view says that frame times need the HUD (WP22 change).
- Without a StatusNotifierItem host the main window shows why the icon is missing and the button, the keyboard
  shortcut `Ctrl+Shift+N` and the menu still open the panel, docked at the bottom right corner of the work area.
- The compare export ends in the native save dialog on all three platforms and the saved file is a valid ZIP with the
  documented manifest.

## Findings

1. **A backend outage signed the desktop app out (fixed).** `requireAccount()` re-verified the session against the
   backend at most every 60 seconds and any failure, including a network error or a timeout, called `clearAccount()`.
   About 15 to 35 seconds after the backend stopped, the panel showed "No monitored nodes." and the tray fell back to
   the idle icon instead of the stale state the spec expects. The session logic now lives in
   `desktop/src/account-session.cjs`: a transient failure (network error, timeout, 408, 425, 429, 5xx, an answer that
   is not JSON) keeps the last verified account for a grace period of five minutes from the last successful check,
   never beyond the session expiry, and the tray and the quick panel show the nodes as stale ("Could not refresh
   nodes"). A 401, 403 or any other refusal still ends the account at once. After the grace period the account is
   signed out and only this machine is published, and the shell recovers about ten seconds after the backend answers,
   plays the last valid account collector and local workload management requests again and so pairs the collector again
   without a restart. See "Backend outages and the signed in account" in `docs/ELECTRON.md`.
2. `GET /monitor/tree?summary=1` took 9 to 12 seconds while the Mac's local node reported about 2000 metrics, and 28
   milliseconds without that node. The panel loads slowly in that case.
3. On Linux the secure storage needs an unlocked keyring. With an autologin session and a locked login keyring the app
   cannot store the session and shows the login page every start.
4. On a loaded VM the first panel open paints late (several seconds on the Windows VM).
5. The Cinnamon watcher `xapp-sn-watcher` is started again by D-Bus activation as soon as a client asks for it, so a
   missing host can only be reproduced by stopping it and its activation file. With only the applets disabled the app
   correctly reports the host as available.
6. The tray hint pointed at "the button below" while the button is above the text. Fixed in WP22.
7. The tray tooltip was written to the shell on every update even when the text had not changed. The text is now compared
   first and written only when it changes.

## Not verified

- **macOS tray and panel.** The development app could not be activated in the automated session (no Accessibility or
  Screen Recording permission, no foreground window), so the menu bar item, its panel and the context menu were not seen.
  Only the deep links and the native save dialog were exercised there.
- **Stale tray icon on Debian and Windows.** Only the published state was traced there, see the notes above.
- **Multiple displays, a moved taskbar, mixed DPI.** The VMs have one display and the taskbar stays at the bottom.
- **FPS and frame times in the HUD.** The HUD shows `--` without a running 3D application and the VMs have no GPU.
- **Native arm64 Windows build.** The x64 build ran under emulation. An arm64 build was not produced.
- **Wayland.** The Debian session is X11. The Wayland backend of the overlay builds and passes its tests but was not run.
- **GNOME Shell.** Only Cinnamon was tried. The hint text for GNOME was read, not seen on GNOME.
- **Windows 100 percent beyond the tray.** Only the tray icon, the tooltip and the docked panel were rechecked there.

## Manual check list

A person with the real hardware should check these:

1. macOS: the menu bar icon shows the bars, a click opens the panel under the icon on the right display, a click
   outside closes it, the right click menu has the HUD toggle and snooze, and the panel follows a change of the
   featured node.
2. macOS with an external display and Windows with two displays: the panel opens on the display that holds the tray
   icon and stays inside that display's work area, also when the taskbar is on the top or on a side.
3. Windows on an arm64 build and on an x64 laptop with a real GPU: HUD frame times, `FPS` and the frame time graph,
   including a DirectX or Vulkan game below the HUD and clicking through it.
4. Linux on GNOME with and without the AppIndicator extension, and on KDE Plasma: icon, tooltip, panel position and the
   hint without the extension.
5. Linux on Wayland: the HUD layer and the click-through region.
6. Mixed DPI, for example a laptop panel at 200 percent and a monitor at 100 percent: the tray icon sharpness and the
   panel size after dragging a window between them.
7. Stop the real backend for a minute and watch the tray and the panel (see finding 1 first).

## How to repeat

1. Build the desktop app for the platform (`desktop/package.json`, `infrastructure/electron.mjs`) and the overlay
   (`cargo build --release` in `desktop/overlay`).
2. Start a backend on a private port block with its own database, point the app at it with the desktop environment
   variables and give the VM a way to reach the port (an SSH reverse tunnel).
3. Seed a few nodes and keep them alive with samples. Change one node's state through the API to watch the Light Feed.
4. Run the checks of the table above with real input and take screenshots from the hypervisor, not from inside the app.
5. Restore every setting that was changed (display scale, tray applets, screensaver lock, keyring) and remove the
   app data, the protocol handler entries and the work folders from the guests.
