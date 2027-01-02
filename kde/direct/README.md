# RiftDesk Direct for Fedora KDE and iPad

This experimental Rust host and iPad app talk directly over your LAN or a private VPN such as Tailscale. One Plasma sharing session stays open while you switch apps. The host shows status, pairing approval and **Stop sharing** in the same window. An approved iPad can reconnect without opening another connection manager.

The two Direct apps use their own protocol. They work as a pair. RustDesk, Windows App, KRDP and the Guacamole gateway use different protocols. The existing [KDE panel](../README.md) remains available.

## First connection

1. On Fedora, sign in to Plasma Wayland. For an adjustable virtual monitor use KWin 6.8 or newer with a matching KDE portal and KScreen. Install the runtime packages, then extract the **RiftDesk-Direct-Fedora-x86_64** workflow artifact.

   ```sh
   sudo dnf install pipewire pipewire-libs wireplumber xdg-desktop-portal xdg-desktop-portal-kde kscreen libxkbcommon mesa-libEGL mesa-libGL
   sha256sum -c RiftDesk-Direct-Fedora-x86_64.tar.gz.sha256
   tar -xzf RiftDesk-Direct-Fedora-x86_64.tar.gz
   ./RiftDesk-Direct-Fedora-x86_64/install-host.sh
   ```

2. Open **RiftDesk Host** from KDE. Choose the private interface your iPad can reach. Tailscale is preferred when present. Keep TCP 47810 private. If the firewall blocks it, allow just the iPad's source address on that interface. Avoid public port forwarding.
3. Select **Virtual · HiDPI**, **2K 4:3**, **200%**, **Lossless RGB** and **Allow keyboard and pointer control**. Click **Start sharing** and approve the KDE request. The listener opens only after the first frame and display checks succeed.
4. Install the signed Direct iPad app using the instructions below. On Fedora, click **Pair a new iPad**. Within two minutes, scan the QR with the iPad Camera or paste the copied link into the app. Tap **Connect**. Allow local networking if iPadOS asks.
5. Compare the six digits on both screens. Click **Approve this iPad** only when they match. The QR carries the address and the host's public key. A new device always needs approval at the host.

Keep the host running. You can minimize it. Closing the window ends sharing. On the iPad, **Disconnect** ends automatic retry. **Forget host** clears the shortcut on the iPad. Use **Forget** under **Paired devices** on Fedora to revoke access, including an active session.

## Returning from another app

On leaving RiftDesk, the app releases input, covers the desktop in the app switcher and asks the host to pause video. The host keeps the virtual monitor and KDE session. When you return, the client checks the existing encrypted connection before accepting new input. A stale connection gets a 1.8 second probe, followed by an immediate fresh connection attempt. Failed attempts back off through 1, 2, 4, 8 and 10 seconds. A rejection, revocation or manual disconnect ends the loop. Network and OS delays are additional.

There is no background execution entitlement. iPadOS can suspend or terminate any ordinary app. If iPadOS kills the process, reopen RiftDesk and tap **Connect** for the saved host. If a network interruption lasts beyond the host's timeout, an approved device opens a fresh session automatically when the client returns. A changed network address requires a new host link.

## Display and controls

| Host selection | Physical pixels | Workspace at 200% |
| --- | --- | --- |
| 2K 4:3 | 2048 × 1536 | 1024 × 768 |
| 11 in | 2388 × 1668 | 1194 × 834 |
| 13 in | 2752 × 2064 | 1376 × 1032 |
| QHD | 2560 × 1440 | 1280 × 720 |

Match the pixel dimensions to your particular iPad model. Manual dimensions, rotation, scale from 100% through 200% and 15, 30 or 60 fps are available. The host requests the physical pixel size over PipeWire and applies scale only to the new virtual output. KScreen must confirm both. On older Plasma versions try **KDE default** for the portal's virtual size, or explicitly choose **Desktop** to share your existing workspace. KDE can include all displays in that workspace.

- **Touch** sends absolute positions. Tap to click, tap with two fingers to right-click and hold briefly before dragging.
- **Trackpad** uses relative motion. Tap to click at the pointer. A hardware pointer can hover over the desktop.
- Swipe with two fingers to scroll. Pinch to zoom and use two fingers to pan a zoomed image. **Fit** restores the whole screen.
- **Full** uses the display edge to edge. **Menu** restores the controls. Rotating the iPad fits the existing desktop without restarting the host.
- **Keyboard** opens the software keyboard and shortcut row. Ctrl and Alt apply to the next action. For a hardware keyboard, close the software keyboard. Some system combinations remain reserved by iPadOS. Character support depends on the KDE keymap.

**Lossless RGB** transmits exact, full-resolution color with changed tiles and LZ4 compression. **Adaptive 4:4:4** can use lossy JPEG with full chroma resolution for motion and then refine the image losslessly when motion stops. Neither path uses a 4:2:0 intermediate. Frame rate is a ceiling. Full-screen motion at 2K needs substantially more bandwidth than a static editor.

## Unattended access and privacy

For repeated visits after sign-in, enable **Request permission to reconnect after sign-in** and **Open and share after Plasma sign-in** before starting. Allow restoration in KDE if offered. An active signed-in desktop, a reachable interface and a valid portal grant are required. KDE decides whether it can restore permission or must ask again. This does not provide pre-login control, wake a sleeping computer, or bypass a lock screen.

The host binds one private IPv4 address. Noise IK authenticates pinned keys and encrypts the stream. At most one paired device can view the session at a time. A returning instance of the same device can replace its own stale socket. No relay, account server or external control service is required. Keep the pairing link private and check the host identity before connecting.

The iPad private key uses device-only Keychain storage while unlocked. Fedora stores identity, grants and the trusted public keys under `$XDG_CONFIG_HOME/riftdesk-direct`, normally `~/.config/riftdesk-direct`. The directory must be owner-only. Do not share these files. Disabling permission restoration removes saved grant tokens. Revoke KDE sharing permission from System Settings if needed.

## Build and sign the iPad app

Use Xcode with the iOS SDK, Rust installed via rustup and an iPad running iPadOS 16 or newer. The app uses native UIKit through Rust bindings. Run commands from `kde/direct`.

```sh
scripts/build-ipad.sh
```

Alternatively extract **RiftDesk-Direct-iPad-unsigned** from **Build RiftDesk Direct** and place `RiftDesk-Direct-iPad-unsigned.ipa` in `dist/`. Only a signed archive can be installed on a physical iPad. Keep Apple signing material on your Mac.

Use a development certificate in your login Keychain and a matching provisioning profile that includes your registered iPad. Use the same app ID and team for future upgrades so Keychain access remains available. Enable Developer Mode when prompted by iPadOS.

```sh
security find-identity -p codesigning -v
xcrun devicectl list devices
export SIGN_IDENTITY='Apple Development: Your Name (XXXXXXXXXX)'
export PROFILE="$HOME/Downloads/YourProfile.mobileprovision"
export BUNDLE_ID='org.example.riftdesk'
export IPAD_UDID='your-connected-device-identifier'
scripts/sign-ipad.sh
```

Replace the sample values with your own. Omit `IPAD_UDID` to create `dist/RiftDesk-Direct-iPad.ipa` for installation through Xcode's Devices and Simulators window. The script only signs a local copy. Development builds expire with their provisioning profile.

## Build and verify on Linux

Use stable Rust 1.93 or newer. The Linux build needs a C linker. The host loads PipeWire at runtime.

```sh
sudo dnf install gcc cargo
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
scripts/package-host.sh
```

For the two integration tests, install the runtime packages above, `pipewire-utils`, `dbus-daemon` and Python 3. Use a temporary Python environment with `dbus-next==0.2.3`. Run `scripts/test-capture.sh`. It starts an isolated D-Bus session, a temporary PipeWire graph, a Rust RGB source and scripted portal and KScreen peers. It exercises the same host and encrypted client code with no live desktop.

On a Mac with an iOS simulator runtime, run `scripts/test-ipad.sh`. It creates a temporary iPad simulator, compares pairing codes with a synthetic loopback peer, switches to Safari, resumes and verifies a changed 2K image and keyboard input on the original session. The fixture is excluded from physical device builds.

## Physical acceptance checklist

Before relying on unattended access, test your particular versions of Plasma, PipeWire and iPadOS.

- Check the virtual output in KDE Display Configuration. Confirm 2048 × 1536 at 200%, then try QHD. The physical screen must keep its original settings.
- Click all four corners in an editor, type, drag, scroll and rotate. Verify crisp single-pixel colored text and test both video modes.
- Hold a modifier, switch to Safari and return. Confirm there is no held key, pairing dialog or new connection manager. Repeat with Wi-Fi disabled and restored.
- Disconnect manually and switch apps again. Confirm it stays disconnected. Revoke the device on Fedora and check that it cannot resume.
- Restart the signed-in Plasma session with the opt-in startup settings. Check that KDE restores the grant or asks you to approve it again.

Licensed under [AGPL-3.0-or-later](../LICENSE).
