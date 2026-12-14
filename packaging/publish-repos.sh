#!/usr/bin/env bash
set -euo pipefail

readonly SKIPPED_STATUS=10
readonly APT_SUITE="stable"
readonly APT_ARCHITECTURES="amd64 arm64"

usage() {
    cat >&2 <<'EOF'
Usage:
  publish-repos.sh check
  publish-repos.sh build PACKAGES_DIR SITE_DIR

check   Imports the signing key and proves that it can sign.
build   Signs the .rpm packages in PACKAGES_DIR and writes the signed APT and
        RPM repositories under SITE_DIR/apt and SITE_DIR/rpm.

Environment:
  APT_GPG_PRIVATE_KEY   Armored private signing key (required).
  APT_GPG_PASSPHRASE    Passphrase of the key (required when the key has one).

Exit status:
  0    Success.
  10   Repository publishing is not available; the reason is printed and the
       release itself is not affected.
  Any other non-zero status is a real failure.
EOF
    exit 2
}

skip() {
    echo "::notice title=APT/RPM repositories skipped::$1"
    exit "$SKIPPED_STATUS"
}

setup_gnupg() {
    GNUPGHOME="$(mktemp -d)"
    export GNUPGHOME
    chmod 700 "$GNUPGHOME"
    trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true; rm -rf "$GNUPGHOME"' EXIT
    PASSPHRASE_FILE="$GNUPGHOME/passphrase"
    printf '%s' "${APT_GPG_PASSPHRASE:-}" >"$PASSPHRASE_FILE"
    chmod 600 "$PASSPHRASE_FILE"
    printf 'allow-loopback-pinentry\n' >"$GNUPGHOME/gpg-agent.conf"
}

gpg_sign() {
    gpg --batch --yes --pinentry-mode loopback \
        --passphrase-file "$PASSPHRASE_FILE" \
        --local-user "$KEY_ID" "$@"
}

import_signing_key() {
    if [ -z "${APT_GPG_PRIVATE_KEY:-}" ]; then
        skip "the APT_GPG_PRIVATE_KEY secret is not set"
    fi
    if ! printf '%s\n' "$APT_GPG_PRIVATE_KEY" | gpg --batch --quiet --import 2>/dev/null; then
        skip "the APT_GPG_PRIVATE_KEY secret is not a valid armored private key"
    fi
    KEY_ID="$(gpg --list-secret-keys --with-colons | awk -F: '/^sec/ { print $5; exit }')"
    if [ -z "$KEY_ID" ]; then
        skip "the APT_GPG_PRIVATE_KEY secret contains no secret key material"
    fi
}

verify_signing() {
    if ! printf 'probe' | gpg_sign --clearsign >/dev/null 2>&1; then
        skip "the signing key rejected the passphrase; set the APT_GPG_PASSPHRASE secret to the passphrase of the key"
    fi
}

prepare_signing() {
    setup_gnupg
    import_signing_key
    verify_signing
}

sign_rpm_packages() {
    local packages_dir="$1"
    local sign_command="%{__gpg} gpg --batch --no-verbose --no-armor --pinentry-mode loopback --passphrase-file $PASSPHRASE_FILE --no-secmem-warning -u %{_gpg_name} -sbo %{__signature_filename} --digest-algo sha256 %{__plaintext_filename}"
    local package
    for package in "$packages_dir"/*.rpm; do
        rpmsign \
            --define "_gpg_name $KEY_ID" \
            --define "__gpg $(command -v gpg)" \
            --define "__gpg_sign_cmd $sign_command" \
            --addsign "$package" >/dev/null
    done
}

build_apt_repository() {
    local packages_dir="$1"
    local apt_dir="$2/apt"
    local suite_dir="$apt_dir/dists/$APT_SUITE"
    local architecture
    mkdir -p "$apt_dir/pool/main"
    cp "$packages_dir"/*.deb "$apt_dir/pool/main/"
    rm -f "$suite_dir/Release" "$suite_dir/Release.gpg" "$suite_dir/InRelease"
    for architecture in $APT_ARCHITECTURES; do
        local binary_dir="$suite_dir/main/binary-$architecture"
        mkdir -p "$binary_dir"
        (cd "$apt_dir" && dpkg-scanpackages --arch "$architecture" pool/main >"dists/$APT_SUITE/main/binary-$architecture/Packages")
        gzip -kf "$binary_dir/Packages"
    done
    (cd "$apt_dir" && apt-ftparchive \
        -o "APT::FTPArchive::Release::Origin=NodeStats" \
        -o "APT::FTPArchive::Release::Label=NodeStats" \
        -o "APT::FTPArchive::Release::Suite=$APT_SUITE" \
        -o "APT::FTPArchive::Release::Codename=$APT_SUITE" \
        -o "APT::FTPArchive::Release::Architectures=$APT_ARCHITECTURES" \
        -o "APT::FTPArchive::Release::Components=main" \
        release "dists/$APT_SUITE" >"$GNUPGHOME/Release")
    mv "$GNUPGHOME/Release" "$suite_dir/Release"
    gpg_sign --armor --detach-sign --output "$suite_dir/Release.gpg" "$suite_dir/Release"
    gpg_sign --clearsign --output "$suite_dir/InRelease" "$suite_dir/Release"
    gpg --armor --export "$KEY_ID" >"$apt_dir/gpg.key"
}

build_rpm_repository() {
    local packages_dir="$1"
    local rpm_dir="$2/rpm"
    mkdir -p "$rpm_dir/Packages"
    cp "$packages_dir"/*.rpm "$rpm_dir/Packages/"
    createrepo_c --quiet "$rpm_dir"
    gpg_sign --armor --detach-sign --output "$rpm_dir/repodata/repomd.xml.asc" "$rpm_dir/repodata/repomd.xml"
    gpg --armor --export "$KEY_ID" >"$rpm_dir/gpg.key"
}

require_packages() {
    local packages_dir="$1"
    local extension
    for extension in deb rpm; do
        if ! compgen -G "$packages_dir/*.$extension" >/dev/null; then
            echo "::error title=No .$extension packages::$packages_dir contains no .$extension files"
            exit 1
        fi
    done
}

build() {
    local packages_dir="$1"
    local site_dir="$2"
    require_packages "$packages_dir"
    prepare_signing
    sign_rpm_packages "$packages_dir"
    build_apt_repository "$packages_dir" "$site_dir"
    build_rpm_repository "$packages_dir" "$site_dir"
    touch "$site_dir/.nojekyll"
    echo "Signed APT and RPM repositories written to $site_dir (key $KEY_ID)"
}

case "${1:-}" in
    check)
        prepare_signing
        echo "Signing key $KEY_ID is ready"
        ;;
    build)
        [ "$#" -eq 3 ] || usage
        build "$2" "$3"
        ;;
    *)
        usage
        ;;
esac
