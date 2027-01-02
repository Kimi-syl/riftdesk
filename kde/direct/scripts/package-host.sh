#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked --release -p riftdesk-host
name="RiftDesk-Direct-Fedora-$(uname -m)"
mkdir -p dist
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
dir="$stage/$name"
mkdir "$dir"
install -m 755 "${CARGO_TARGET_DIR:-target}/release/riftdesk-host" "$dir/"
install -m 644 host/assets/io.riftdesk.Host.{desktop,svg} README.md ../LICENSE "$dir/"
install -m 755 scripts/install-host.sh "$dir/"
tar -C "$stage" -czf "dist/$name.tar.gz" "$name"
(cd dist && sha256sum "$name.tar.gz" | tee "$name.tar.gz.sha256")
