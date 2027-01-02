#!/usr/bin/env bash
# Start a disposable PipeWire graph in an isolated session. The test consumes
# only the named Rust test generator, never an existing desktop or camera.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export XDG_RUNTIME_DIR="$work" XDG_CONFIG_HOME="$work/config" XDG_STATE_HOME="$work/state" XDG_CACHE_HOME="$work/cache"
unset PIPEWIRE_REMOTE PIPEWIRE_RUNTIME_DIR
cargo build --locked -p riftdesk-host --example test-screen
dbus-run-session -- bash -euo pipefail <<'SHELL'
pipewire >"$XDG_RUNTIME_DIR/pipewire.log" 2>&1 & pw=$!
wireplumber >"$XDG_RUNTIME_DIR/wireplumber.log" 2>&1 & wp=$!
cleanup() {
    if [[ -n ${portal:-} ]]; then kill "$portal" 2>/dev/null || true; wait "$portal" || true; fi
    if [[ -n ${source_pid:-} ]]; then kill "$source_pid" 2>/dev/null || true; wait "$source_pid" || true; fi
    kill "$wp" 2>/dev/null || true
    wait "$wp" || true
    kill "$pw" 2>/dev/null || true
    wait "$pw" || cat "$XDG_RUNTIME_DIR/pipewire.log" >&2
}
trap cleanup EXIT
export RIFT_SYNTHETIC_SOCKET="$XDG_RUNTIME_DIR/pipewire-0"
for _ in {1..100}; do [[ -S "$RIFT_SYNTHETIC_SOCKET" ]] && break; sleep 0.05; done
"${CARGO_TARGET_DIR:-target}/debug/examples/test-screen" & source_pid=$!
for _ in {1..100}; do
    if pw-dump 2>/dev/null >"$XDG_RUNTIME_DIR/nodes" && grep -q riftdesk-test-screen "$XDG_RUNTIME_DIR/nodes"; then break; fi
    sleep 0.1
done
read -r RIFT_TEST_NODE RIFT_TEST_SERIAL < <(python3 - "$XDG_RUNTIME_DIR/nodes" <<'PY'
import json, sys
for node in json.load(open(sys.argv[1])):
    props=node.get('info',{}).get('props',{})
    if props.get('node.name')=='riftdesk-test-screen':
        print(node['id'], props['object.serial'])
        break
PY
)
export RIFT_TEST_NODE RIFT_TEST_SERIAL
cargo test --locked -p riftdesk-host synthetic_pipewire -- --ignored --nocapture
export PATH="$PWD/scripts/fixtures:$PATH" XDG_SESSION_TYPE=wayland
python3 scripts/fixtures/portal.py & portal=$!
for _ in {1..50}; do [[ -e "$XDG_RUNTIME_DIR/portal-ready" ]] && break; sleep 0.1; done
[[ -e "$XDG_RUNTIME_DIR/portal-ready" ]]
cargo test --locked -p riftdesk-host synthetic_portal -- --ignored --nocapture
SHELL
