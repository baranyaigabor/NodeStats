#!/usr/bin/env bash
set -euo pipefail

usage() {
    cat >&2 <<'EOF'
Usage:
  release-checks.sh version [TAG]
  release-checks.sh notes VERSION
  release-checks.sh assets VERSION DIRECTORY

version  Prints the release version after proving that Cargo.toml, Cargo.lock
         and CHANGELOG.md agree and, when TAG is given, that TAG is v<version>.
notes    Prints the CHANGELOG.md section of VERSION.
assets   Proves that DIRECTORY holds every release asset of VERSION.

Run it from the repository root.
EOF
    exit 2
}

fail() {
    echo "::error title=Release verification::$1" >&2
    exit 1
}

manifest_version() {
    awk '
        /^\[package\]/ { in_package = 1; next }
        /^\[/ { in_package = 0 }
        in_package && /^version[[:space:]]*=/ {
            gsub(/[" ]/, "")
            split($0, parts, "=")
            print parts[2]
            exit
        }
    ' Cargo.toml
}

lockfile_version() {
    awk '
        /^name = "nodestats"$/ { found = 1; next }
        found && /^version = / {
            gsub(/[" ]/, "")
            split($0, parts, "=")
            print parts[2]
            exit
        }
    ' Cargo.lock
}

release_version() {
    local tag="${1:-}"
    local version lock_version
    version="$(manifest_version)"
    lock_version="$(lockfile_version)"
    if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        fail "Cargo.toml has the version '${version}', which is not a plain MAJOR.MINOR.PATCH release version"
    fi
    if [ "$lock_version" != "$version" ]; then
        fail "Cargo.lock has nodestats ${lock_version:-<missing>} but Cargo.toml has ${version}; run cargo build and commit Cargo.lock"
    fi
    if ! grep -q "^## \[${version}\]" CHANGELOG.md; then
        fail "CHANGELOG.md has no '## [${version}]' section"
    fi
    if [ -n "$tag" ] && [ "$tag" != "v${version}" ]; then
        fail "the tag ${tag} does not match Cargo.toml version ${version}; expected v${version}"
    fi
    echo "$version"
}

release_notes() {
    local version="$1"
    local notes
    notes="$(awk -v heading="## [${version}]" '
        index($0, heading) == 1 { printing = 1; next }
        printing && /^## / { exit }
        printing && !started && $0 == "" { next }
        printing { started = 1; print }
    ' CHANGELOG.md)"
    if [ -z "$notes" ]; then
        fail "CHANGELOG.md has no content under '## [${version}]'"
    fi
    printf '%s\n' "$notes"
}

expected_assets() {
    local version="$1"
    cat <<EOF
nodestats-${version}-linux-amd64.tar.gz
nodestats-${version}-linux-arm64.tar.gz
nodestats-${version}-macos-arm64.tar.gz
nodestats-${version}-macos-arm64.pkg
nodestats-${version}-macos-x64.tar.gz
nodestats-${version}-macos-x64.pkg
nodestats-${version}-windows-x64.exe
nodestats-${version}-windows-arm64.exe
nodestats_${version}_amd64.deb
nodestats_${version}_arm64.deb
nodestats-${version}-1.x86_64.rpm
nodestats-${version}-1.aarch64.rpm
EOF
}

verify_assets() {
    local version="$1"
    local directory="$2"
    local asset
    local missing=()
    while IFS= read -r asset; do
        if [ ! -s "$directory/$asset" ]; then
            missing+=("$asset")
        fi
    done < <(expected_assets "$version")
    if [ "${#missing[@]}" -gt 0 ]; then
        fail "missing or empty release assets in ${directory}: ${missing[*]}"
    fi
    echo "All $(expected_assets "$version" | wc -l | tr -d ' ') release assets of ${version} are present"
}

case "${1:-}" in
    version)
        [ "$#" -le 2 ] || usage
        release_version "${2:-}"
        ;;
    notes)
        [ "$#" -eq 2 ] || usage
        release_notes "$2"
        ;;
    assets)
        [ "$#" -eq 3 ] || usage
        verify_assets "$2" "$3"
        ;;
    *)
        usage
        ;;
esac
