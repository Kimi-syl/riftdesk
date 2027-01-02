#!/usr/bin/env bash
# Supply a local Apple development certificate identity and matching device
# provisioning profile. Signing assets and the signed IPA stay on this Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SIGN_IDENTITY:?Choose an Apple Development identity from security find-identity -p codesigning -v}"
: "${PROFILE:?Set PROFILE to the absolute path of your development.mobileprovision}"
: "${BUNDLE_ID:?Set BUNDLE_ID to your registered app ID, such as org.example.riftdesk}"
[[ "$BUNDLE_ID" =~ ^[A-Za-z0-9.-]+$ && -f "$PROFILE" ]] || exit 2
mkdir -p dist
work=$(mktemp -d "$PWD/dist/signing.XXXXXX")
trap 'rm -rf "$work"' EXIT
unzip -q dist/RiftDesk-Direct-iPad-unsigned.ipa -d "$work"
app="$work/Payload/RiftDesk.app"
security cms -D -i "$PROFILE" >"$work/profile.plist"
python3 - "$work" "$BUNDLE_ID" <<'PY'
from pathlib import Path
from datetime import datetime, timezone
import plistlib, sys

base = Path(sys.argv[1])
app_id = sys.argv[2]
profile = plistlib.loads((base / "profile.plist").read_bytes())
if profile["ExpirationDate"].replace(tzinfo=timezone.utc) <= datetime.now(timezone.utc):
    raise SystemExit("Provisioning profile expired")
if "iOS" not in profile["Platform"] or not profile.get("ProvisionedDevices"):
    raise SystemExit("Use an iOS provisioning profile that includes your iPad")
allowed = profile["Entitlements"]
prefix = profile["ApplicationIdentifierPrefix"][0]
identifier = prefix + "." + app_id
pattern = allowed["application-identifier"]
if not (identifier == pattern or pattern.endswith("*") and identifier.startswith(pattern[:-1])):
    raise SystemExit("Bundle ID does not match the provisioning profile")
team = allowed["com.apple.developer.team-identifier"]
entitlements = {
    "application-identifier": identifier,
    "com.apple.developer.team-identifier": team,
    "keychain-access-groups": [identifier],
    "get-task-allow": bool(allowed.get("get-task-allow", False)),
}
(base / "entitlements.plist").write_bytes(plistlib.dumps(entitlements))
info = base / "Payload/RiftDesk.app/Info.plist"
bundle = plistlib.loads(info.read_bytes())
bundle["CFBundleIdentifier"] = app_id
info.write_bytes(plistlib.dumps(bundle))
PY
cp "$PROFILE" "$app/embedded.mobileprovision"
codesign --force --sign "$SIGN_IDENTITY" --entitlements "$work/entitlements.plist" \
    --generate-entitlement-der --timestamp=none "$app"
codesign --verify --strict "$app"
(cd "$work" && zip -qry signed.ipa Payload)
mv "$work/signed.ipa" dist/RiftDesk-Direct-iPad.ipa
echo "Signed dist/RiftDesk-Direct-iPad.ipa"
echo "Use Xcode Devices and Simulators, or set IPAD_UDID to install via devicectl."
if [[ -n ${IPAD_UDID:-} ]]; then
    xcrun devicectl device install app --device "$IPAD_UDID" "$app"
fi
