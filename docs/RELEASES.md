# Reproducible releases

Use the Node version in `.node-version` and the pnpm version in `packageManager`.
Container bases and services are pinned by digest. Renovate covers the pnpm
workspace, frontend/backend Dockerfiles, Compose services, GitHub Actions,
Expo and Electron packages. Install the Renovate GitHub app for this repository (and each clone) to
activate `.github/renovate.json`; the config alone cannot create PRs. Updates
are scheduled weekly, related minor/patch framework updates are grouped, and
automatic merging is disabled. Review each PR and its CI results before merging.
CI audits development and production packages at high severity or above.
Test dependency/image updates, including database restoration for major database
changes.

The release workflow runs verification, then builds amd64/arm64 web images,
produces SBOM/provenance metadata, and pushes commit-tagged images to GHCR on a
`v*` tag or manual dispatch. Set GitHub repository variables `APP_ID`, `APP_NAME`,
`APP_URL`, `APP_DOMAIN`, `APP_DESCRIPTION`, and `TURNSTILE_SITE_KEY` for frontend
build-time public configuration. Keep backend credentials in deployment secrets;
never put them into frontend build arguments. The workflow records immutable
image digests in its summary. The desktop matrix builds
alongside verification. The frontend image contains the installers, Linux CLI
archives and checksums. Use a `vX.Y.Z` tag for a versioned release or run the
workflow manually to build the default app version.

Set `BACKEND_IMAGE` and `FRONTEND_IMAGE` to those digest references in `.env`:

```bash
node infrastructure/compose.mjs production pull backend frontend migrate
node infrastructure/compose.mjs production up --no-build --detach --wait
```

For an Access-protected deployment, set the GitHub Actions repository variable
`PRIVATE_DEPLOYMENT=true` before building the release image. Indexing metadata
is set at frontend build time.

`pnpm prod:up` intentionally builds local images. Use the `--no-build` command
above when deploying prebuilt images. Keep previous digests and a database backup
for rollback; see [DATABASE.md](./DATABASE.md) for schema compatibility.

Production packaging derives a dedicated deployment lockfile from the workspace
lockfile. Injected workspace packages are synchronized after their build scripts.

Development containers mount source directories, not dependency volumes. This
makes `pnpm dev:rebuild` actually refresh dependencies after a lockfile change.
Changes to app configuration files, CSS at the frontend package root, or image
configuration also need a rebuild. TypeScript files under `src` reload normally. Nginx refreshes Docker service DNS
so container recreation does not leave stale upstream addresses.

ClamAV's verified 1.5.4 Docker image is AMD64-only, so its optional profile uses
explicit emulation on ARM hosts. Other selected service images support ARM.
Do not expose the internal tunnel listener (8081) publicly: it trusts Cloudflare's
client-IP header. Published listener 80 overwrites forwarded client headers.
Only proxy 80 is published in production. `PROD_BIND_ADDRESS` selects its
host interface and defaults to loopback. A Cloudflare tunnel does not require a
public host bind. For another trusted TLS ingress, set `PROD_BIND_ADDRESS` to the
interface that ingress can reach and route it to the published proxy port.
Keep listener 8081 private because it trusts Cloudflare's client-IP header.
Set `APP_DOMAIN` or `APP_URL` to the client-visible HTTPS origin separately;
a bind address is not a browser URL.

The Expo app can be built for iOS and Android with EAS after connecting an Expo
account and configuring store signing. See [EXPO.md](./EXPO.md).
Electron desktop builds use `desktop.yml`; see [ELECTRON.md](./ELECTRON.md)
for identity, installers, signing requirements, and artifacts.

### Website downloads

The Downloads page serves the files of `frontend/public/downloads`. In the manual release mode it names them after
two constants in `frontend/src/lib/collector-release.ts`: `collectorRelease` (`<version>-<revision>`, the revision is
the first 12 characters of the commit the agent was built from) and `desktopRelease`. To publish a release:

1. Build the agent packages with `client/packaging/package.sh` and the desktop installers, then copy both sets
   with their `SHA256SUMS.txt` files into `frontend/public/downloads`.
2. Set `collectorRelease` and `desktopRelease` to the versions of the files. The two move independently: a desktop
   patch release changes only `desktopRelease` and leaves the agent files and `collectorRelease` as they are.
   Remove the installers of the previous desktop release from the directory, because the production image would
   ship and serve them.
3. Run `pnpm downloads:verify`. It derives the file list from the page code
   (`frontend/src/app/(main)/downloads/download-files.ts`), checks that every linked file exists and matches the
   checksum list of its release, reports `nodestats-desktop-*` files the page does not offer (leftovers of an
   earlier desktop release), and exits non-zero with the name of the first problem otherwise. Use
   `--scope cli` or `--scope desktop` to check one product, and `--published-version <version>` to check the file
   names of a release published on GitHub.

The agent files of earlier releases are tracked in git (`git add -f`). The desktop installers are 100 MB class files
and stay out of git: `.gitignore` excludes `nodestats-desktop-*` in that directory. The files are part of the
frontend image, so they must be present in the build context of the production build.

The desktop section of the page is only built in when `NEXT_PUBLIC_NODESTATS_DOWNLOADS=true` is set for the
frontend build (`docker-compose.prod.yml` defaults it to `false`). Leave `NEXT_PUBLIC_NODESTATS_CLI_VERSION` unset to
keep the manual release mode.

Where the update feeds are served from:

| Feed    | Path                                                                                                | Origin                                             | Listener                                                                               |
| ------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Desktop | `/downloads/nodestats-desktop-updates-v1.json`                                                      | origin of `NATIVE_API_URL`                         | native listener 8083, which only passes this feed and the versioned desktop installers |
| Agent   | `/downloads/nodestats-updates-v1.json` and `/downloads/nodestats-agent-<version>-<os>-<arch>[.exe]` | `https://nodestats.hu` (`NODESTATS_UPDATE_ORIGIN`) | web listeners 80 and 8081, which pass everything in `frontend/public/downloads`        |

The agent feed needs the raw agent executables under their `nodestats-agent-*` names, so it cannot be derived from
the packaged agent files of the manual release. Agents built without the update public key never request it.

Sign the desktop feed after the installers are in place and check it with the public key the clients embed:

```sh
NODESTATS_UPDATE_PRIVATE_KEY_FILE=<path of the PKCS#8 PEM key> NODESTATS_UPDATE_PUBLIC_KEY=<64 hex characters> \
    node infrastructure/sign-updates.mjs frontend/public/downloads <desktop version> --desktop-only
NODESTATS_UPDATE_PUBLIC_KEY=<64 hex characters> pnpm downloads:verify-feed
```

The check refuses a signature of another key, a feed that lists other files than the page links, and any installer
whose size or SHA-256 differs from the feed or from the checksum list of the release.

### Desktop download updates and agent boot updates

The desktop app checks its signed update feed at startup and every 15 minutes while running. The header shows the update only when the feed lists a newer build. The download is verified before installation, which requires a second click and confirmation. Release the feature once through the normal desktop installer so subsequent releases can use it.

To enable signed updates, configure the repository variable `NODESTATS_UPDATE_PUBLIC_KEY` with the 32-byte Ed25519 public key as 64 hexadecimal characters. Store the matching PKCS#8 PEM private key in the GitHub Actions secret `NODESTATS_UPDATE_PRIVATE_KEY`. The packaged clients embed only the public key. Keep the signing key private and retain it across releases so existing installations continue to trust the feed.

The frontend release job publishes desktop metadata at `/downloads/nodestats-desktop-updates-v1.json` and the combined feed at `/downloads/nodestats-updates-v1.json`. The desktop checks the Downloads path on the origin of `NATIVE_API_URL`. For the manual production release, pass `--desktop-only` to `infrastructure/sign-updates.mjs` and set `NODESTATS_UPDATE_PRIVATE_KEY_FILE` to the protected local key. Publish the six versioned desktop packages and the feed together. Reuse the key from the first update-capable release.

The managed CLI can use its existing Cloudflare Access service credentials when they match the same HTTPS origin and the Access policy grants access to the download routes. Bump the desktop release tag and the agent's Cargo version when publishing releases of both.

Install the first update-capable CLI as a normal release and run `nodestats setup` once. Later boot updates are installed in the service account's private cache. The system-installed bootstrap executable and saved pairing stay in place. The startup check is time-limited. If a download is unavailable or fails verification, the launcher uses the last verified cached version or its own installed version. Docker and Kubernetes agents continue to use the version in the container image.
