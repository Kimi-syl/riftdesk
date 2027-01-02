#!/usr/bin/env bash
# A new, disposable iPad simulator with an isolated loopback-only RGB peer.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
work=$(mktemp -d)
udid=""
peer=""
clean_up() {
    if [[ -n "$peer" ]]; then kill "$peer" 2>/dev/null || true; fi
    if [[ -n "$udid" ]]; then
        xcrun simctl io "$udid" screenshot dist/ipad-last.png || true
        xcrun simctl shutdown "$udid" || true
        xcrun simctl delete "$udid" || true
    fi
    rm -rf "$work"
}
trap clean_up EXIT
wait_for() {
    local file=$1
    for _ in {1..240}; do
        [[ -s "$file" ]] && return 0
        if [[ -n "$peer" ]] && ! kill -0 "$peer" 2>/dev/null; then break; fi
        sleep 0.2
    done
    echo "Timed out waiting for $(basename "$file")" >&2
    return 1
}

scripts/build-ipad.sh simulator-test
cargo build --release --locked -p riftdesk-protocol --features host --example simulator-host
xcrun simctl list --json >"$work/simulators.json"
read -r runtime model < <(python3 - "$work/simulators.json" <<'PY'
import json, sys
catalog = json.load(open(sys.argv[1]))
runtimes = [r for r in catalog["runtimes"] if r["isAvailable"] and r["name"].startswith("iOS ")]
for runtime in sorted(runtimes, key=lambda r: tuple(map(int,r["version"].split("."))), reverse=True):
    models = runtime.get("supportedDeviceTypes", []) or catalog["devices"].get(runtime["identifier"], [])
    for device in models:
        if device["name"].startswith("iPad"):
            print(runtime["identifier"], device.get("deviceTypeIdentifier") or device["identifier"])
            raise SystemExit()
raise SystemExit("Install an iOS Simulator runtime in Xcode")
PY
)
udid=$(xcrun simctl create "RiftDesk-CI-$$" "$model" "$runtime")
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
bundle=io.riftdesk.direct
xcrun simctl install "$udid" dist/simulator-test/RiftDesk.app
documents="$(xcrun simctl get_app_container "$udid" "$bundle" data)/Documents"
"${CARGO_TARGET_DIR:-target}/release/examples/simulator-host" "$work" & peer=$!
wait_for "$work/invitation"
SIMCTL_CHILD_RIFT_SIMULATOR_TEST=$(cat "$work/invitation")
export SIMCTL_CHILD_RIFT_SIMULATOR_TEST
xcrun simctl launch "$udid" "$bundle"
wait_for "$documents/compare"
cp "$documents/compare" "$work/compare.tmp"
mv "$work/compare.tmp" "$work/compare"
wait_for "$documents/live"
xcrun simctl io "$udid" screenshot dist/ipad-live.png
unset SIMCTL_CHILD_RIFT_SIMULATOR_TEST
xcrun simctl launch "$udid" com.apple.mobilesafari
wait_for "$work/paused"
xcrun simctl launch "$udid" "$bundle"
wait_for "$documents/resumed"
wait_for "$work/passed"
cat "$work/passed"
echo
xcrun simctl io "$udid" screenshot dist/ipad-resumed.png
touch "$work/done"
wait "$peer"
peer=""
