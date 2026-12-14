# Compatibility check tooling

Small, dependency free scripts that run an agent and a server against each other on one machine and
record what happens. They back the compatibility matrix of the specification work (old agent against new
server, new agent against old server, new agent against new server) and the platform smoke runs. They are
test tools for throwaway local servers and are never meant for a real deployment.

All ports of a run stay in the range 41100 to 41199 so parallel runs on one machine do not collide.

## Local test server

| Script                                                                                                                      | Purpose                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `smtp-sink.mjs --port P --spool DIR`                                                                                        | Accepts mail on `127.0.0.1:P` and writes every message to `DIR`, so the one time sign-in code can be read without a mail provider.                                                                                             |
| `start-backend.mjs --dir backend --port P --database NAME [--postgres-port --redis-port --smtp-port] --log FILE --pid FILE` | Starts `dist/main.js` of a built backend (the current checkout or a baseline worktree) detached, with the environment of a local test server (migrations on, SMTP sink as mail provider). Postgres and Redis must already run. |
| `cli.mjs login --base URL --spool DIR --email ADDRESS --cookie-file FILE`                                                   | Signs an account up and in, including the email second factor, and stores the session cookie.                                                                                                                                  |
| `cli.mjs request --base URL --email ADDRESS --cookie-file FILE METHOD PATH [JSON]`                                          | Sends an authenticated request with the stored session and prints the status and body.                                                                                                                                         |
| `cli.mjs approve --base URL --email ADDRESS --cookie-file FILE CODE`                                                        | Approves the pairing code an agent printed.                                                                                                                                                                                    |
| `capture-proxy.mjs --port P --upstream URL --capture FILE`                                                                  | Forwards the agent traffic to the server and records, per sample upload, the status, the sizes and the section names and statuses. No metric value and no credential is kept.                                                  |

`session.mjs` holds the sign-in flow the `cli.mjs` commands share.

## Platform smoke run

`agent-smoke.sh BINARY OUTPUT_DIRECTORY [RUN_SECONDS]` (macOS and Linux) and
`agent-smoke.ps1 -Binary EXE -OutputDirectory DIRECTORY [-RunSeconds N]` (Windows, start it with
`powershell -NoProfile -ExecutionPolicy Bypass -File`) run `nodestats desktop-local` for one minute with a
private state directory and write into the output directory:

- `version.txt` and `platform.txt` with the agent version and the operating system,
- `local.jsonl` and `local.err`, the standard output and the log of the agent,
- `usage.tsv` with the elapsed seconds, the CPU seconds and the resident memory in KiB every five seconds,
- `status.json` and `status.exit`, the output and the exit code of `nodestats status --json` taken in the
  middle of the run while the agent is publishing.

`desktop-local` needs no server and no pairing. The shell script reads `AGENT_ARGUMENTS` (default
`--interval-ms 2000 --read-only`) to run an older binary that does not know a flag.

## Validation

`validate-sections.mjs [--json] [LABEL=]DIRECTORY...` reads one or more smoke output directories and prints, per
run, a Markdown summary:

- every top level section of `local.jsonl` checked against its zod schema in `SAMPLE_SECTION_SCHEMAS` of
  `shared/src/sample-sections.ts`, the registry the server uses (build the shared package first with
  `pnpm build:shared`),
- the status of each section and of each of its sources,
- the verdict `valid`, `differs` (the parse dropped or replaced a field, so the agent sent something the
  schema does not describe) or `INVALID`,
- CPU share (whole run and steady state after ten seconds), peak resident memory, log size and panics, and the
  result of `status --json`.

The exit code is 1 when a section is invalid or the log contains a panic. `section-validation.mjs` and
`run-summary.mjs` hold the pure logic and have unit tests next to them.
