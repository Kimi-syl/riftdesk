#!/usr/bin/env bash
# Run on a Mac with Xcode and Rust installed.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-device}
features=app
case "$mode" in
    device) sdk=iphoneos; platform=iPhoneOS; target=aarch64-apple-ios ;;
    simulator|simulator-test)
        sdk=iphonesimulator
        platform=iPhoneSimulator
        if [[ $(uname -m) == arm64 ]]; then target=aarch64-apple-ios-sim; else target=x86_64-apple-ios; fi
        if [[ $mode == simulator-test ]]; then features=app,simulator-test; fi
        ;;
    *) echo 'Usage: scripts/build-ipad.sh [device|simulator|simulator-test]' >&2; exit 2 ;;
esac
export IPHONEOS_DEPLOYMENT_TARGET=16.0
SDKROOT=$(xcrun --sdk "$sdk" --show-sdk-path)
export SDKROOT
rustup target add "$target"
cargo build -p riftdesk-ipad --locked --release --target "$target" --features "$features" --bin RiftDesk

mkdir -p dist
stage=$(mktemp -d "$PWD/dist/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Payload/RiftDesk.app"
mkdir -p "$app"
cp "${CARGO_TARGET_DIR:-target}/$target/release/RiftDesk" "$app/RiftDesk"
cp ipad/Info.plist ipad/PrivacyInfo.xcprivacy "$app/"
plist=/usr/libexec/PlistBuddy
"$plist" -c 'Add :CFBundleSupportedPlatforms array' -c "Add :CFBundleSupportedPlatforms:0 string $platform" \
    -c "Add :DTPlatformName string $sdk" "$app/Info.plist"
xcrun --sdk "$sdk" actool --platform "$sdk" --target-device ipad \
    --minimum-deployment-target "$IPHONEOS_DEPLOYMENT_TARGET" --app-icon AppIcon \
    --output-partial-info-plist "$stage/icons.plist" --compile "$app" ipad/Assets.xcassets
"$plist" -c "Merge '$stage/icons.plist'" "$app/Info.plist"
plutil -lint "$app/Info.plist" "$app/PrivacyInfo.xcprivacy"
test -s "$app/Assets.car"
test -x "$app/RiftDesk"
xcrun vtool -show-build "$app/RiftDesk"
if [[ $mode == device ]]; then
    # A device archive needs the owner's Apple signing identity and profile.
    if codesign -d "$app/RiftDesk" 2>/dev/null; then codesign --remove-signature "$app/RiftDesk"; fi
    (cd "$stage" && zip -qry unsigned.ipa Payload)
    mv "$stage/unsigned.ipa" dist/RiftDesk-Direct-iPad-unsigned.ipa
    unzip -tq dist/RiftDesk-Direct-iPad-unsigned.ipa
    shasum -a 256 dist/RiftDesk-Direct-iPad-unsigned.ipa
else
    codesign --force --sign - "$app"
    codesign --verify --strict "$app"
    mkdir -p "dist/$mode"
    rm -rf "dist/$mode/RiftDesk.app"
    mv "$app" "dist/$mode/"
fi
