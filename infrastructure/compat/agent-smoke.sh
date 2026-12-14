#!/usr/bin/env bash
set -euo pipefail

SAMPLE_INTERVAL_MS=2000
DEFAULT_AGENT_ARGUMENTS="--interval-ms $SAMPLE_INTERVAL_MS --read-only"
POLL_PERIOD_SECONDS=5
DEFAULT_RUN_SECONDS=60

usage() {
    echo "usage: agent-smoke.sh BINARY OUTPUT_DIRECTORY [RUN_SECONDS]" >&2
    exit 64
}

cpu_seconds() {
    case "$(uname -s)" in
        Linux) awk -v ticks="$(getconf CLK_TCK)" '{ print ($14 + $15) / ticks }' "/proc/$1/stat" ;;
        Darwin) ps -o time= -p "$1" | awk -F'[:.]' '{ print ($1 * 60) + $2 + ($3 / 100) }' ;;
        *) echo "unsupported operating system" >&2; return 1 ;;
    esac
}

resident_kib() {
    ps -o rss= -p "$1" | tr -d ' '
}

elapsed_seconds() {
    echo $(( $(date +%s) - STARTED_AT ))
}

pause() {
    read -r -t "$1" -u 4 || true
}

record_usage() {
    printf '%s\t%s\t%s\n' "$(elapsed_seconds)" "$(cpu_seconds "$1")" "$(resident_kib "$1")" >>"$OUTPUT_DIRECTORY/usage.tsv"
}

record_status() {
    local exit_code=0
    NODESTATS_STATE_DIR="$STATE_DIRECTORY" "$BINARY" status --json >"$OUTPUT_DIRECTORY/status.json" 2>"$OUTPUT_DIRECTORY/status.err" || exit_code=$?
    echo "$exit_code" >"$OUTPUT_DIRECTORY/status.exit"
}

open_holders() {
    mkfifo "$STDIN_FIFO" "$PAUSE_FIFO"
    exec 3<>"$STDIN_FIFO" 4<>"$PAUSE_FIFO"
}

release_holders() {
    exec 3>&- 4>&-
    rm -f "$STDIN_FIFO" "$PAUSE_FIFO"
}

start_agent() {
    NODESTATS_STATE_DIR="$STATE_DIRECTORY" "$BINARY" desktop-local $AGENT_ARGUMENTS \
        <"$STDIN_FIFO" >"$OUTPUT_DIRECTORY/local.jsonl" 2>"$OUTPUT_DIRECTORY/local.err" 3>&- 4>&- &
    AGENT_PID=$!
}

observe_agent() {
    local status_taken=false
    while [ "$(elapsed_seconds)" -lt "$RUN_SECONDS" ] && kill -0 "$AGENT_PID" 2>/dev/null; do
        record_usage "$AGENT_PID" || break
        if [ "$status_taken" = false ] && [ "$(elapsed_seconds)" -ge $(( RUN_SECONDS / 2 )) ]; then
            record_status
            status_taken=true
        fi
        pause "$POLL_PERIOD_SECONDS"
    done
}

[ $# -ge 2 ] || usage
BINARY=$1
OUTPUT_DIRECTORY=$2
RUN_SECONDS=${3:-$DEFAULT_RUN_SECONDS}
AGENT_ARGUMENTS=${AGENT_ARGUMENTS:-$DEFAULT_AGENT_ARGUMENTS}
STATE_DIRECTORY="$OUTPUT_DIRECTORY/state"
STDIN_FIFO="$OUTPUT_DIRECTORY/stdin.fifo"
PAUSE_FIFO="$OUTPUT_DIRECTORY/pause.fifo"

rm -rf "$OUTPUT_DIRECTORY"
mkdir -p "$STATE_DIRECTORY"
"$BINARY" --version >"$OUTPUT_DIRECTORY/version.txt"
uname -srm >"$OUTPUT_DIRECTORY/platform.txt"

open_holders
STARTED_AT=$(date +%s)
start_agent
observe_agent
release_holders
wait "$AGENT_PID" || true
rm -rf "$STATE_DIRECTORY"
echo "smoke run finished: $OUTPUT_DIRECTORY"
