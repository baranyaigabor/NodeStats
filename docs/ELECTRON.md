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

## Build and deploy

Set these values in the production backend environment and restart that backend.
Use the same app scheme in the release build.

```dotenv
NATIVE_AUTH_ENABLED=true
NATIVE_APP_SCHEME=nodestats
NATIVE_TRUSTED_ORIGINS=app://localhost
```

The `APP_URL` hosts browser authorization. The optional build-time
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
Leave `APP_URL=https://nodestats.hu` so browser sign-in and OAuth callbacks
continue through the website. The tunnel directs the API hostname to the
internal Nginx listener on port 8083. That listener exposes the desktop routes
and accepts native authentication and node credentials through the existing
backend. Browser session cookies are stripped, with the email OTP challenge
as the only exception.

The release workflow builds installers for Apple silicon and Intel, Windows x64
and ARM64, and Linux x64 and ARM64. It separately archives the Linux collector
for each architecture and copies the verified artifacts and SHA-256 checksums
into the NextStack frontend image. Use that image's digest when deploying.
For local builds, copy the named artifacts into `frontend/public/downloads/`
and set `NEXT_PUBLIC_NODESTATS_DOWNLOADS=true` before building the frontend.

The CI installer workflow accepts optional signing secrets
`MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `WIN_CSC_LINK` and
`WIN_CSC_KEY_PASSWORD`. Configure release signing and notarization before
distributing installers. See [Releases](./RELEASES.md) for the Docker deploy.
