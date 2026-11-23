#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
node infrastructure/setup.mjs init
node infrastructure/setup.mjs doctor
node infrastructure/compose.mjs development up --build --detach --wait
