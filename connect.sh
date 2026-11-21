#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
    echo 'Start the web app with ./start.sh before connecting this machine.' >&2
    exit 1
fi

cargo_bin="$(command -v cargo || true)"
if [[ -z "$cargo_bin" && -x "$HOME/.cargo/bin/cargo" ]]; then
    cargo_bin="$HOME/.cargo/bin/cargo"
fi
if [[ -z "$cargo_bin" ]]; then
    echo 'Install Rust from https://rustup.rs, then run ./connect.sh again.' >&2
    exit 1
fi

server="$(node --input-type=module --env-file=.env -e "import {resolveEnvironment} from './infrastructure/config.mjs'; console.log(resolveEnvironment('development').APP_URL)")"
exec "$cargo_bin" run --locked --manifest-path client/Cargo.toml -- run --server "$server" "$@"
