#!/usr/bin/env bash
# A new, disposable iPad simulator with an isolated loopback-only RGB peer.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p dist
work=$(mktemp -d)
udid=""
peer=""
clean_up() {
    local result=$?
    if [[ -n "$peer" ]]; then kill "$peer" 2>/dev/null || true; fi
    if [[ -n "$udid" ]]; then
        xcrun simctl io "$udid" screenshot dist/ipad-last.png || true
        if [[ -e "$work/stderr" ]]; then tail -n 100 "$work/stderr"; fi
        if [[ $result != 0 ]]; then
            xcrun simctl spawn "$udid" log show --last 6m --style compact \
                --predicate 'process == "RiftDesk" OR (process == "SpringBoard" AND eventMessage CONTAINS "io.riftdesk.direct")' \
                | tail -n 90 || true
            # Only include crash summaries for this test app.
            for report in "$HOME"/Library/Logs/DiagnosticReports/RiftDesk-*.ips; do
                if [[ -f "$report" && "$report" -nt "$work/simulators.json" ]]; then
                    grep -E 'exception|termination|faultingThread|lastExceptionBacktrace|"triggered":true' "$report" | cut -c 1-2400 | head -n 10 || true
                fi
            done
        fi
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
scripts/build-ipad.sh simulator-test
cargo build --release --locked -p riftdesk-protocol --features host --example simulator-host
xcrun simctl bootstatus "$udid" -b
# Warm the new simulator's UIKit and Keychain services outside the timed test.
xcrun simctl launch "$udid" com.apple.Preferences
bundle=io.riftdesk.direct
xcrun simctl install "$udid" dist/simulator-test/RiftDesk.app
documents="$(xcrun simctl get_app_container "$udid" "$bundle" data)/Documents"
"${CARGO_TARGET_DIR:-target}/release/examples/simulator-host" "$work" & peer=$!
wait_for "$work/invitation"
SIMCTL_CHILD_RIFT_SIMULATOR_TEST=$(cat "$work/invitation")
export SIMCTL_CHILD_RIFT_SIMULATOR_TEST
SIMCTL_CHILD_RUST_BACKTRACE=1 SIMCTL_CHILD_NSUnbufferedIO=YES \
    xcrun simctl launch --stderr="$work/stderr" --stdout="$work/stdout" "$udid" "$bundle"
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
