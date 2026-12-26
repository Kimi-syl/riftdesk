# RiftDesk

**Remote play for your PC.** RiftDesk turns a Windows gaming PC into a private, browser-controlled remote desktop with a customizable touch + keyboard overlay built for games.

Your PC runs a small Windows host. Your phone, tablet, or another PC opens the web client in a browser (or the Capacitor native shell) on the same network, pairs with the 6-digit PIN shown on the host screen, and gets the live screen plus a glassy on-screen keypad. Every overlay button injects **ordinary PC keyboard scan codes and mouse events** through Win32 `SendInput` - no virtual Xbox controller, no ViGEm, no driver install. Games see a real keyboard and mouse, including FPS mouse-look from the Look pad or pointer-lock mode.

> **Status: 0.2.4.** LAN-first and local-only. No cloud relay, no accounts, no telemetry.

---

## Contents

- [Feature checklist](#feature-checklist)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Using RiftDesk](#using-riftdesk)
- [Pairing & security](#pairing--security)
- [Repository layout](#repository-layout)
- [Development setup](#development-setup)
- [Tests](#tests)
- [Release build](#release-build)
- [GitHub Actions builds](#github-actions-builds)
- [Mobile native build](#mobile-native-build)
- [Deployment & networking](#deployment--networking)
- [Limitations & known issues](#limitations--known-issues)
- [Documentation index](#documentation-index)

---

## Feature checklist

Status at 0.2.4. See [Limitations](#limitations--known-issues) for the honest gaps.

| Area | Feature | Status |
| --- | --- | --- |
| Host | WinForms host UI: PIN with countdown, New PIN, primary LAN URL, QR code, connected clients, input toggle, disconnect all, open web client | [x] |
| Host | Headless mode for QA/automation (`--headless`, `--ready-file`, fixed `--pin`) | [x] |
| Host | Live screen streaming: GDI capture -> JPEG frames over WebSocket, flow-controlled with acks (60 fps target / quality 60 defaults; actual fps limited by capture/JPEG encode speed) | [x] |
| Host | System audio streaming: WASAPI loopback of the default playback device -> stereo 16-bit PCM over `/ws/audio` (20 ms chunks, ~60 ms client jitter buffer); host toggle, `--no-audio`, lazy capture only while a paired client listens | [x] |
| Host | Clipboard text exchange (on-demand): `clipboardGet` / `clipboardSet` over `/ws`, plain text only, 8,192-char cap, no background monitoring, `--no-clipboard` to disable | [x] |
| Host | Real keyboard input: W3C key codes -> scan codes via `SendInput`, multi-source refcount, combos, multi-touch holds | [x] |
| Host | Real mouse input: absolute pointer, relative mouse-look (`moveRel`), left/right/middle buttons, wheel | [x] |
| Host | Hard auto-release: socket close, abort, timeout, pause, disconnect-all, shutdown all release every held key/button | [x] |
| Host | Pairing: 6-digit PIN (5 min, rotates), 10-token cap, SHA-256-hashed tokens persisted, per-IP brute-force lockout | [x] |
| Host | Paired-devices dialog: lists every paired device (name, paired date, last seen, connected status), revoke one device or revoke all; revoking immediately disconnects that device | [x] |
| Host | Tray icon: closing the window hides to the system tray while the host keeps serving; tray menu (Open, Copy link, New PIN, Disconnect all, Paired devices, Allow clipboard exchange, Start with Windows, Exit); single-instance UI | [x] |
| Host | TLS via PFX (`--tls-cert` / `--tls-password`) -> HTTPS + WSS | [x] |
| Host | Native Tailscale integration: detects the installed tailnet, publishes via Tailscale Serve HTTPS, shows the tailnet URL/QR, and never enables public Funnel | [x] |
| Web client | Boot/connect screen: same-origin auto-detect, remote host form, recent hosts, friendly errors | [x] |
| Web client | Session stage: live canvas, latency (ping RTT), connection-lost overlay with Reconnect | [x] |
| Web client | Keyboard capture (physical `KeyboardEvent.code`, held-key tracking, release on blur/hidden/disconnect) | [x] |
| Web client | Touch/keyboard overlay: key buttons, multi-key combo buttons, mouse buttons, Look pad - multi-touch, percentage-positioned | [x] |
| Web client | Remote screen touch & pointer: **Direct touch** (camera/absolute: cursor moves to the touched point, then click/drag - never clicks at the old cursor) or **Touchpad** (drag = relative cursor move, tap = click, touch-and-hold = drag, two fingers = scroll), switchable from the toolbar and Settings; mouse hover/drag unchanged | [x] |
| Web client | Touch overlay buttons with true multi-touch (key combos, mouse buttons, Look pad) | [x] |
| Web client | Mouse look via pointer lock (desktop browsers); Look pad fallback on iOS where pointer lock is unavailable | [x] |
| Web client | Layout editor: drag/resize, add/delete/duplicate layouts and items, record key combos, opacity, export/import JSON | [x] |
| Web client | Settings: sensitivity (0.2-5.0), overlay opacity, tap-canvas behaviour, PC sound on/off + volume, keep-screen-awake, **Release all keys** panic button | [x] |
| Web client | Sound: toolbar Sound button, "Tap to hear PC sound" autoplay unlock, volume slider, graceful "host is not sharing audio" / unavailable states, wake lock to stop the phone sleeping mid-game | [x] |
| Web client | Settings -> Clipboard: **Copy PC clipboard** to this device, load this device's clipboard, type/paste text and **Send to PC** (8,192-char cap, clear errors, works on plain LAN HTTP via copy fallback) | [x] |
| Web client | PWA: manifest, icons, offline app-shell service worker (never caches `/api` or `/ws`), standalone, safe areas, fullscreen | [x] |
| Web client | Capacitor-aware: absolute host URLs, token per host origin, works from the native bundle origin | [x] |
| Mobile shells | Capacitor 9 Android + iOS projects (`com.riftdesk.app`, webDir `../client/dist`), cleartext/ATS for LAN HTTP, dark background, both orientations | [x] signed Android APK + unsigned iOS IPA built in GitHub Actions; installing on iPhone requires Apple signing |
| Tooling | `scripts/build.ps1` one-command release build (client + tests + self-contained single-file host + zip) | [x] |
| Tooling | `scripts/run-host.ps1`, `scripts/dev.ps1` | [x] |
| Not in 0.2.4 | File transfer, automatic/background clipboard sync, microphone upload, gamepad emulation, cloud relay, view-only role, auto-update | [ ] |

---

## How it works

```
+---------------------------- Windows PC ----------------------------+
|  RiftDesk.Host.exe (WinForms UI or --headless)                    |
|   +- Kestrel: serves the web client + /api/* + /ws + /ws/audio on port 47800 |
|   +- PairingService: PIN -> bearer token (hashed at rest)         |
|   +- InputArbiter -> WindowsInputSink: SendInput scan codes / mouse |
|   +- GdiScreenSource: GDI capture -> JPEG frames (9-byte header) over WebSocket |
|   +- WasapiLoopbackAudioSource: system sound -> stereo s16le PCM over /ws/audio |
+-------------------------------+-----------------------------------+
                                |  LAN HTTP / WebSocket (or HTTPS/WSS with --tls-cert)
              +-----------------+------------------+
   Phone / tablet / PC browser            Capacitor shell (Android / iOS)
   (PWA served by the host,               (bundles the same web client from
    or installed to home screen)           ../client/dist, connects to a host URL)
```

- **One WebSocket** carries screen frames (binary JPEG) and control messages (text JSON); a **separate `/ws/audio` WebSocket** carries system audio (raw stereo s16le PCM chunks) so sound never competes with screen-frame acks. The protocol is described in [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **The web client is local-first**: layouts, sensitivity, overlay preferences, and pairing tokens live in the browser's `localStorage`; nothing is uploaded anywhere except to the host you pair with.
- **The host is the safety authority**: it releases held keys/buttons on disconnect, abort, heartbeat timeout, input pause, disconnect-all, and shutdown, independently of the client.

---

## Quick start

### Requirements

- **To run the release build:** Windows 10/11 x64. Nothing else - the host is a self-contained single-file exe.
- **To build from source:** Node.js 24+ (npm), .NET 8 SDK, PowerShell (Windows PowerShell 5.1+ or PowerShell 7). Optional: Android Studio for Android, macOS + Xcode for iOS.
- **To connect:** a phone/tablet/second PC on the **same network** with a current browser (Chrome, Edge, Safari 16+, Firefox).

### 1. Start the host on your gaming PC

**Option A - release zip (recommended for players):**

1. Download / build `dist/RiftDesk-Host-win-x64.zip` and extract it somewhere permanent.
2. Run `RiftDesk.Host.exe`. Windows Defender Firewall will ask for network access - allow it on **Private networks** (see [docs/DEPLOY.md](docs/DEPLOY.md#windows-firewall)).
3. The host window shows the primary LAN URL, a big **6-digit PIN** with a countdown, and a QR code.

**Option B - from source (developers):**

```powershell
# one-time: build client + tests + host (see "Release build")
.\scripts\build.ps1

# UI mode, running from source
.\scripts\run-host.ps1

# headless QA mode (fixed dev PIN 246810, ready file in .riftdesk-data\ready.json)
.\scripts\run-host.ps1 -Headless

# run the published exe instead
.\scripts\run-host.ps1 -UsePublished
```

### 2. Connect from your phone or another PC

**Easiest:** scan the QR code in the host window, or open `http://<your-pc-ip>:47800` in the browser. Find your PC's IP with `ipconfig` (IPv4 address, e.g. `192.168.1.20`).

1. The client detects the RiftDesk host (same-origin mode) and asks for the PIN shown on the PC.
2. Type the 6-digit PIN -> **Connect**. The PIN is valid for 5 minutes and rotates after every successful pairing.
3. The remote screen appears. Use the overlay keypad, the Look pad, or turn on **Keyboard capture** / **Mouse look**.
4. The device remembers its pairing token; next time it connects without a PIN until you use **Forget this device** or the token is evicted.

**On the same PC:** open `http://localhost:47800` in a browser - handy for testing the overlay with a mouse.

**With the native app:** build and install the Android/iOS shell (see [Mobile native build](#mobile-native-build)), then enter `http://<your-pc-ip>:47800` and the PIN on the connect screen.

> **Firewall:** if the phone cannot reach the host, the most common cause is Windows Defender Firewall. Allow TCP port 47800 on private networks - exact steps in [docs/DEPLOY.md](docs/DEPLOY.md#windows-firewall).

### Optional: install app-style (Start Menu shortcut)

Prefer not to run the exe from a folder each time? The release zip is portable; this script copies it into `%LOCALAPPDATA%\Programs\RiftDesk` and adds a Start Menu shortcut (paired-device data stays in `%LOCALAPPDATA%\RiftDesk` and is kept across updates):

```powershell
# from the repository root (builds first if dist\RiftDesk-Host-win-x64 is missing)
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Launch

# with a Desktop shortcut, autostart at sign-in, and (from an Administrator shell) a Private-network firewall rule
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DesktopShortcut -StartWithWindows -FirewallRule -Launch
```

Updating later = stop RiftDesk (tray -> Exit), run the new build, and run `scripts\install.ps1` again. `-NoBuild` installs whatever is already in `dist\`.

> **Sound:** the host shares PC audio automatically (toggle in the host window; `--no-audio` turns it off). In the session, tap the green **"Tap to hear PC sound"** chip (or the **Sound** toolbar button) once to satisfy browser autoplay rules; adjust volume in **Settings → Sound & display**. While connected, the phone keeps its screen awake.

---

## Using RiftDesk

### Connect screen

- **Same-origin mode** (web client served by the host): shows "Connect to this PC", the host name, and either the PIN field or a one-click **Connect** card when a stored token is still valid.
- **Remote-host mode** (Capacitor app, or a web client hosted elsewhere): enter the host address, e.g. `192.168.1.20` (normalized to `http://192.168.1.20:47800`) or the full `http://host:47800` / `https://host:port`; then the PIN and an optional client name. Recent hosts are remembered.
- Errors are shown inline: wrong/expired PIN, rate-limited (with countdown), host unreachable, invalid address. The PIN is never logged or stored.

### Session toolbar

From left to right: brand + connection dot, host name, latency (ping RTT, updated every 4 s) and frame rate, then the controls:

| Control | What it does |
| --- | --- |
| **Touch mode** (touch devices) | Switches the remote screen between **Direct** touch (tap/drag exactly where you touch) and **Touchpad** (relative cursor: drag to move, tap to click, hold to drag, two fingers to scroll). The same switch is in **Settings -> Input -> Screen touch mode**; the choice is remembered per device. |
| **Sound** | Streams PC system audio to this device (on by default). Browsers need one tap to allow playback: tap the button or anywhere on the screen when it says "Tap to hear PC sound". Click again to mute. Hidden/disabled when the host is not sharing audio. |
| **Keyboard capture** | Forwards your physical keyboard (`e.code`) to the PC while on. Keys are released on toggle-off, window blur, tab hidden, page hide, disconnect, or when the host pauses input. Ignored while typing in input fields. |
| **Mouse look** | Desktop browsers: click the remote screen to lock the pointer; mouse movement becomes relative mouse motion (`moveRel`) - real FPS mouse-look. **Esc** or toggling off exits pointer lock. Hidden/disabled on iOS, where pointer lock is unavailable - use the **Look pad** instead. |
| **Overlay** | Shows/hides the touch overlay (on by default, persisted). |
| **Edit layout** | Opens the layout editor. While editing, overlay buttons do not send input and keyboard capture is paused. |
| **Fullscreen** | Requests browser fullscreen where supported (hidden when unsupported and in the native Android/iOS apps, which are already full-screen; DOM fullscreen in the native shells is disabled). |
| **Settings** | Sensitivity slider (0.2-5.0, default 1.0), overlay opacity, "tap canvas = left click" toggle, **Screen touch mode** (Direct touch / Touchpad), PC sound toggle + volume slider, keep-screen-awake toggle, Clipboard, and the **Release all keys** panic button. |
| **Disconnect** | Closes the session deliberately. |

On narrow screens the toolbar collapses to icon buttons with tooltips/aria-labels.

### Overlay

The overlay is a transparent, percentage-positioned layer above the remote screen. It is **not a gamepad** - every button is a key or mouse button on your PC.

- **Key buttons** send key down/up for every key in their combo (e.g. `Shift`+`W` holds both) with a shared source per finger. Multi-touch works: one thumb on `W`, one on `Space`, one on `Shift` are three independent holds that stay down together.
- **Mouse buttons** send left/right/middle button down/up with the same press/release semantics.
- **Look pad** is a trackpad for the camera: drag to send relative mouse motion, with sensitivity and a fractional accumulator so slow drags are not lost. One finger can drive the Look pad while others hold keys.
- Buttons are glassy keycaps with a bright lime pressed state, sized for thumbs (>=44 px).
- Built-in layouts: **FPS Twin-Thumb** (default) and **WASD Essentials**, plus your own.

**Remote screen pointer (mouse & touch):** with Mouse look off, interacting with the remote screen itself (not the overlay) controls the PC pointer. Mouse hover = absolute move, click = left button. Touch has two modes, switched from the toolbar button (touch devices) or **Settings -> Input -> Screen touch mode** and remembered per device:

- **Direct touch (default):** the cursor jumps to the point you touch and clicks there (move is sent before the press, so taps land where you touch instead of at the old cursor position). Drag to drag, lift to release.
- **Touchpad:** works like a laptop trackpad. Drag one finger to move the PC cursor relatively (scaled so crossing the canvas crosses the same fraction of the PC screen; fractional deltas are accumulated so slow drags aren't lost). Tap to left-click where the cursor already is. Touch and hold (~0.4 s) to hold the left button, then drag and release. Drag two fingers up/down to scroll with the mouse wheel.

**Mouse look (pointer lock):** toggle on, click the screen, and the pointer locks; movement becomes relative mouse motion, mouse buttons and wheel are forwarded. Overlay buttons are not clickable while locked. The host applies the raw deltas; sensitivity is applied on the client.

**Portrait hint:** in portrait the client shows a hint to rotate for the full overlay - it never blocks use.

### Layout editor

Open from the toolbar.

- Tap an item to select it; drag to move; drag the bottom-right handle (>=28 px) to resize. Positions and sizes are stored as percentages of the viewport and clamped to 0-100 %.
- Side panel: layout selector, **New**, **Duplicate**, **Rename**, **Delete** (the last layout cannot be deleted), **Add key button**, **Add mouse button**, **Add look pad**, overlay opacity, **Reset built-ins**, **Export JSON**, **Import JSON**.
- Inspector: label, color (lime / cyan / pink / amber / violet), font size, **Record keys** (hold modifiers, press the main key - e.g. hold Shift and press W -> `["ShiftLeft","KeyW"]`; 1-5 keys), a quick key picker, mouse button choice, delete.
- Every change auto-saves to `localStorage` (`riftdesk.layouts.v1`). Export downloads the layout JSON; import validates the file and rejects malformed data without touching your current layouts.

### PWA & mobile browser tips

- Install the web client to your home screen from the browser menu ("Add to Home Screen" / "Install app") for a standalone, dark, full-screen experience.
- The service worker caches only the app shell for offline launch; `/api` and `/ws` are never cached.
- In the session, pull-to-refresh and zoom are suppressed; use the **Fullscreen** button for the most screen space. On Android Chrome, fullscreen can lock landscape.

---

## Tailscale integration (native, low latency)

When **Tailscale for Windows** is installed and connected, the WinForms host automatically detects the local node and publishes RiftDesk through `tailscale serve` on HTTPS port **47843** (kept separate from TailRemote's 7443 so both can coexist). The host's Tailscale card shows the tailnet status, **Copy** and **Open web client** use the tailnet HTTPS URL, and the QR code encodes it for a phone on the same tailnet:

```
https://<machine>.<tailnet>.ts.net:47843
```

- **Native, no bundled VPN client:** RiftDesk calls the installed `tailscale.exe` directly, discovers it from Program Files, the Tailscale Windows service, or PATH, and uses the existing WireGuard identity/service. Nothing is logged, no node keys are read, and there is no cloud account or relay inside RiftDesk.
- **Low latency:** Tailscale Serve proxies to the local RiftDesk listener over loopback and leaves media on Tailscale's direct peer-to-peer WireGuard path. The host also reports the direct tailnet IPv4 URL (for example `http://100.x.y.z:47800`) in headless status/ready files; that URL skips the local Serve proxy for the lowest overhead when you do not need a browser secure context. Use the HTTPS URL for PWA install, fullscreen, and service-worker features.
- **Requirements:** Install Tailscale for Windows, sign in, and connect. Enable **MagicDNS** and **HTTPS Certificates** in the Tailscale Admin Console for the automatic Serve route. If Tailscale is turned on after RiftDesk started, click **Retry Tailscale** in the host window.
- **Safety:** if port 47843 already serves another app, RiftDesk refuses to overwrite it. It also refuses any route with public **Funnel** enabled. The host removes the Serve rule it created when it exits gracefully. RiftDesk's PIN/token authentication still applies on the tailnet; Tailscale adds private network access, not a replacement for pairing.
- **Headless mode:** `--tailscale` enables it explicitly (headless defaults to off for QA isolation); `--tailscale-https-port <port>` changes 47843; `--no-tailscale` disables it in UI mode. The ready file includes a `tailscale` object with `state`, `url`, `directUrl`, `dnsName`, `peerCount`, and `error`.
- **Local TLS:** if you start the host with `--tls-cert`, automatic Tailscale Serve setup is skipped with a clear status message (Serve expects a local HTTP target). Use the direct tailnet URL or run Tailscale Serve manually instead.

---

## Pairing & security

- **PIN:** 6 random digits shown only on the host screen, valid for **5 minutes**, rotated on expiry, on every successful pairing, and by **New PIN**. A fixed PIN (`--pin`) exists only for dev/QA.
- **Token:** 32 random bytes (base64url, 43 chars), returned once to the client and stored there. The host stores only its SHA-256 hash in `%LOCALAPPDATA%\RiftDesk\state.json`. At most **10** tokens; pairing an 11th evicts the oldest.
- **Brute-force guard:** 5 failed PIN attempts from one IP within 60 s locks that IP out for 60 s.
- **What a token grants:** screen view and full keyboard/mouse control, unless the host operator has turned remote input off. Treat tokens like passwords.
- **Host operator controls:** pause remote input (releases every held key/button and tells clients), New PIN, Disconnect all, Paired devices (per-device revoke / revoke all), system audio on/off, and Quit. Closing the window hides the host to the system tray; Exit from the tray menu quits and releases all input.
- **LAN HTTP by default:** traffic is **not encrypted** on your local network. For untrusted networks use host TLS (`--tls-cert`), a trusted TLS reverse proxy, or Tailscale - see [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/SECURITY.md](docs/SECURITY.md).
- **Never expose port 47800 directly to the internet.** Tailscale Funnel or router port-forwarding without TLS + an auth layer is not supported.
- **To revoke one device:** open **Paired (N)** in the host window (or the tray menu's **Paired devices…**) and click **Revoke selected**. The device is disconnected immediately, its token is removed from `state.json`, and it must pair again with a fresh PIN. **Revoke all** removes every stored token and disconnects all devices - no need to delete `state.json` or restart. Client-side, use **Forget this device**.

The full threat model and operator guidance live in [docs/SECURITY.md](docs/SECURITY.md).

---

## Repository layout

| Path | Contents |
| --- | --- |
| `host/RiftDesk.Core` | Server, pairing, input arbiter, Win32 input injection, GDI screen capture (net8.0-windows) |
| `host/RiftDesk.Host` | WinForms host app + headless CLI -> `RiftDesk.Host.exe` |
| `host/RiftDesk.Tests` | xUnit tests for Core (fake input sink + fake screen, ephemeral ports) |
| `host/RiftDesk.InputProbe` | QA console tool that watches real key state and self-tests the real injection path |
| `client/` | React + TypeScript + Vite PWA (overlay, layout editor, service worker, icons) |
| `mobile/` | Capacitor 9 Android/iOS shells + sync/build scripts |
| `scripts/` | `build.ps1`, `install.ps1`, `run-host.ps1`, `dev.ps1` |
| `docs/` | `PROTOCOL.md`, `ARCHITECTURE.md`, `SECURITY.md`, `MOBILE.md`, `DEPLOY.md` |
| `qa/` | Independent E2E evidence: screenshots, logs, `REPORT.md` |
| `dist/` | Build output: `RiftDesk-Host-win-x64/` and `RiftDesk-Host-win-x64.zip` (generated) |

---

## Development setup

Prerequisites: **Node.js 24+**, **.NET 8 SDK**, **PowerShell 5.1+** (the built-in Windows PowerShell is enough; PowerShell 7 works too). Windows 10/11 for the host (it uses Win32 capture/input APIs).

```powershell
# from the repository root

# 1. client dependencies
npm --prefix client install

# 2. dev loop: headless host (fixed dev PIN 246810) + Vite dev server with /api + /ws proxy
.\scripts\dev.ps1
#    -> opens the Vite URL (usually http://localhost:5173); pair with PIN 246810

# 3. or run the pieces separately
.\scripts\run-host.ps1 -Headless     # host only
npm --prefix client run dev          # Vite only (host must be on port 47800)
```

- The Vite dev server proxies `/api` and `/ws` to `http://127.0.0.1:47800`, so keep the host on the default port when using `npm run dev`.
- `scripts/dev.ps1 -NoHost` runs only Vite; `scripts/dev.ps1 -UsePublished` runs the published exe as the dev host.
- If script execution is blocked by your PowerShell execution policy, run `powershell -ExecutionPolicy Bypass -File .\scripts\build.ps1` (or `pwsh -File ...` if you have PowerShell 7).
- Host CLI (both UI and headless, see `RiftDesk.Host.exe --help`):

| Flag | Meaning |
| --- | --- |
| `--headless` | Run without the WinForms UI (QA/automation). |
| `--port <int>` | Listen port, default `47800`; `0` = ephemeral (tests). |
| `--bind <ip>` | Bind address, default `0.0.0.0`. |
| `--pin <6 digits>` | Fixed dev/QA PIN (never rotates). Omit for a secure rotating PIN. |
| `--webroot <dir>` | Folder containing the built client (`index.html`). |
| `--data-dir <dir>` | State/log directory, default `%LOCALAPPDATA%\RiftDesk`. |
| `--fps <int>` / `--quality <int>` | Stream settings (fps target 2-60, JPEG quality 20-95; defaults 60 / 60). The actual rate is capped by GDI capture + JPEG encode speed (no hardware encoding) and by client acks/network. |
| `--display <index>` | Captured display index (default primary). |
| `--no-input` | Start with remote keyboard & mouse disabled. |
| `--audio` / `--no-audio` | Share PC system audio (WASAPI loopback) with paired clients. Default on; `--no-audio` disables capture in UI and headless modes. |
| `--clipboard` / `--no-clipboard` | Allow on-demand plain-text clipboard exchange with paired clients (default on; `--no-clipboard` disables it). |
| `--tailscale` / `--no-tailscale` | Enable Tailscale Serve integration in headless mode / disable it in UI mode (UI mode enables it automatically when Tailscale is available). |
| `--tailscale-https-port <port>` | Tailnet HTTPS port for Tailscale Serve, default `47843`. |
| `--tls-cert <pfx>` `--tls-password <pw>` | Serve HTTPS + WSS with a PFX certificate. |
| `--ready-file <path>` | Headless: write `{"url":"...","pin":"..."}` atomically once listening. |
| `--log-file <path>` | Optional log file. |

> The dev/QA PIN `246810` used by the scripts is a convenience for local testing only. For real use, run the host UI (or headless without `--pin`) so the PIN rotates and expires.

---

## Tests

```powershell
# client: Vitest (protocol, input state, layout store, ...)
npm --prefix client test

# host: xUnit (KeyMap, InputArbiter, pairing, HTTP/WS integration with fake sink + fake screen)
dotnet test host/RiftDesk.sln -c Release
```

- Host tests never touch the real desktop and do not require admin: they inject a recording `IInputSink` and a fake `IScreenSource` and run Kestrel on ephemeral ports.
- The live proof of real input injection is `host/RiftDesk.InputProbe`:

```powershell
# self-test: focused test window, simultaneous W+Shift+Space hold through the real
# WindowsInputSink/InputArbiter path, plus a relative mouse move
dotnet run --project host/RiftDesk.InputProbe -c Release -- --selftest

# watch real key state while you use the browser client / overlay
dotnet run --project host/RiftDesk.InputProbe -c Release -- --watch --seconds 60 --out qa\input-watch.log
```

`--selftest` prints PASS/FAIL and exits 0/1; on a non-interactive desktop it reports SKIP instead of hanging.

Independent end-to-end evidence (screenshots, logs, pass/fail per requirement) lives in `qa/REPORT.md`.

---

## Release build

```powershell
.\scripts\build.ps1
```

One idempotent command, safe to re-run:

1. `npm install` + `npm run build` in `client/` -> `client/dist`
2. `npm test` in `client/`
3. `dotnet test host/RiftDesk.sln -c Release`
4. `dotnet publish host/RiftDesk.Host/RiftDesk.Host.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o dist/RiftDesk-Host-win-x64`
5. copies `client/dist` into `dist/RiftDesk-Host-win-x64/wwwroot` and `README.md` next to the exe
6. zips the folder -> `dist/RiftDesk-Host-win-x64.zip`

Artifacts:

| Artifact | What it is |
| --- | --- |
| `dist/RiftDesk-Host-win-x64/` | Self-contained host folder: `RiftDesk.Host.exe`, `wwwroot/` (web client), `README.md` |
| `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` | Self-contained single-file win-x64 host (no .NET install needed on the target PC) |
| `dist/RiftDesk-Host-win-x64/wwwroot/` | Built web client served by the host (also usable as a PWA) |
| `dist/RiftDesk-Host-win-x64.zip` | Zip of the folder above - copy this to the gaming PC |

Options: `-SkipTests` (fast packaging iteration - never ship that build), `-SkipClientInstall`, `-NoZip`. The script fails loudly with a red `BUILD FAILED` line and non-zero exit code on the first failure.

Run the published host standalone:

```powershell
cd dist\RiftDesk-Host-win-x64
.\RiftDesk.Host.exe            # WinForms UI, rotating PIN, serves .\wwwroot
# or headless:
.\RiftDesk.Host.exe --headless --port 47800 --pin 246810 --ready-file ready.json
```

---

## GitHub Actions builds

`.github/workflows/build.yml` builds and tests RiftDesk on GitHub-hosted runners:

- **Windows host + web client** (`windows-latest`): runs `scripts/build.ps1 -SkipClientInstall` (client + host tests, publish, zip) and uploads `RiftDesk-Host-win-x64.zip`.
- **Android release APK** (`ubuntu-latest`): builds the client, runs `cap sync android`, then `./gradlew assembleRelease` signed with the repository's keystore secrets, and verifies the APK with `apksigner`.
- **iOS device build** (`macos-latest`): runs `cap sync ios` (including CocoaPods), compiles the Release device app for arm64 with code signing disabled, packages it as `RiftDesk-iOS-unsigned.ipa`, and verifies the bundle identifier and executable.
- **Tag releases** (`v*`): attaches the host zip, signed Android APK and unsigned iOS IPA to a GitHub Release.

The workflow runs on pushes to `main`, pull requests, `v*` tags and manual `workflow_dispatch`. Download the latest artifacts from **Actions -> Build RiftDesk -> latest run -> Artifacts** (30-day retention). The Android job is skipped for pull requests from forks because secrets are not available there. The iOS IPA is unsigned and cannot be installed on an iPhone until it is signed with an Apple Developer certificate and provisioning profile.

Required repository secrets for signed Android builds (Settings -> Secrets and variables -> Actions):

| Secret | Contents |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 of the `.keystore` / `.jks` file |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore (store) password |
| `ANDROID_KEY_ALIAS` | Key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | Key password |

For a local signed release, set the same values as environment variables (except `ANDROID_KEYSTORE_PATH` is the path to the keystore file) and run `.\gradlew.bat assembleRelease` in `mobile\android`: see [docs/MOBILE.md](docs/MOBILE.md#release-apk--aab-signed). Keystores and passwords are git-ignored and never written into the repository.

---

## Mobile native build

The `mobile/` folder is a **Capacitor 9** project (`appId com.riftdesk.app`, `appName RiftDesk`, `webDir ../client/dist`) with checked-in `android/` and `ios/` native projects. It bundles the same web client; it never embeds the host.

```powershell
cd mobile
npm install
npm run sync            # build client/dist, copy it into both native projects, cap sync
npm run android:open    # Android Studio (needs Android SDK)
npm run ios:open        # Xcode (macOS only)
```

Native builds require the Android SDK (Android Studio) or macOS + Xcode. GitHub Actions builds and verifies both the signed Android APK and an unsigned iOS device IPA; installing that IPA on a physical iPhone additionally requires Apple signing credentials. Exact commands, native prerequisites, LAN HTTP / ATS configuration, signing, and troubleshooting are in **[docs/MOBILE.md](docs/MOBILE.md)**.

There is no separate Windows client app: on the PC, the client is the same PWA/web client served by the host (open its LAN URL or `http://127.0.0.1:47800`, or click **Open web client** in the host window).

- **Optional native spike:** an experimental NSH + GPUI TSX shell lives in `native/`; see [docs/NATIVE.md](docs/NATIVE.md). It is not part of the 0.2.4 deliverable and is not required to build or run RiftDesk.

---

## Deployment & networking

- **Same LAN (default):** run `RiftDesk.Host.exe` on the PC, open `http://<pc-ip>:47800` on the phone. Plain HTTP/WS, zero configuration, trusted networks only.
- **Windows firewall:** allow inbound TCP **47800** on Private networks. Exact PowerShell / UI steps: [docs/DEPLOY.md](docs/DEPLOY.md#windows-firewall).
- **HTTPS/WSS on the host:** `RiftDesk.Host.exe --tls-cert C:\certs\riftdesk.pfx --tls-password <pw>` -> clients use `https://<pc>:47800`.
- **Tailscale / reverse proxy:** the host integrates with the installed Tailscale automatically in UI mode (or with `--tailscale` in headless mode), or you can place it behind a manual `tailscale serve` / TLS reverse proxy. Walkthroughs: [docs/DEPLOY.md](docs/DEPLOY.md#option-c---tailscale-recommended-for-remote-play).
- **Never port-forward 47800 on your router.** See [docs/SECURITY.md](docs/SECURITY.md) and [docs/DEPLOY.md](docs/DEPLOY.md).

---

## Limitations & known issues

Honest list for 0.2.4:

- **Touch maps to mouse + keyboard.** The phone's touchscreen drives the PC pointer in Direct-touch or Touchpad mode (plus the on-screen key/mouse pads); Windows-native touch/pen/multi-touch gestures (pinch-zoom, two-finger pan in apps, pen pressure) are not injected. Overlay buttons support true multi-touch holds.
- **No audio, file transfer, automatic clipboard sync, or microphone upload.** Video, system audio (PC -> device, receive-only), input, and on-demand plain-text clipboard exchange are supported. In the session, open **Settings -> Clipboard** to copy the PC clipboard to this device or send text to the PC clipboard (max 8,192 characters, plain text only, never monitored in the background). Start the host with `--no-clipboard` to turn it off.
- **System audio needs an active Windows playback device.** The host captures the default playback device with WASAPI loopback (Requires Windows 10+; audio from apps using exclusive-mode WASAPI may be silent). If no device is available, the client shows a clear "unavailable" message and everything else keeps working. Audio starts only while the host toggle is on and at least one paired client is listening (`--no-audio` disables it entirely); browsers require one tap before audio can play.
- **Anti-cheat / raw-input games may ignore or block synthetic input.** RiftDesk injects ordinary `SendInput` scan-code key and mouse events - no driver, no gamepad emulation, no anti-cheat bypass. Games that use exclusive raw input or kernel-level anti-cheat may not respond, and some may consider remote input a violation of their terms. Use it where remote play is permitted.
- **No virtual gamepad.** Games that only support controllers are not supported; keyboard+mouse games only.
- **The CI iOS IPA is unsigned.** GitHub Actions compiles the iPhone device app and packages an IPA without Apple signing; install it only after signing it with your Apple Developer certificate and provisioning profile. A locally installable signed IPA also requires macOS + Xcode.
- **iOS has no pointer lock.** Use the Look pad for camera control; the Mouse look toggle is hidden/disabled there.
- **LAN HTTP is unencrypted by default.** Use `--tls-cert`, a TLS reverse proxy, or Tailscale on untrusted networks. Self-signed certificates trigger browser warnings and can prevent PWA installation / service-worker registration.
- **Browser security context:** the PWA / service worker / fullscreen / pointer lock need a secure context. `http://localhost` is a secure context, but `http://<lan-ip>:47800` is not - on phones, install the PWA from HTTPS (Tailscale Serve / reverse proxy / host TLS with a trusted cert) if you need those features. The core session (screen + overlay + touch input) works over plain LAN HTTP in any modern browser.
- **iOS local network permission:** the first connection to a LAN host triggers the iOS "Local Network" prompt; denying it makes the host unreachable.
- **Tokens are bearer credentials.** Anyone with a device that holds a token has full control while remote input is enabled. There is no view-only role yet. Revoke individual devices or all devices from the host's **Paired devices** dialog (revoking disconnects that device immediately); on the client, **Forget this device** removes the local token.
- **PIN guessing is only slowed, not prevented** (per-IP rate limit + 5-minute rotation).
- **One display at a time** (default primary; `--display` selects another).
- **Performance depends on the LAN and the host CPU** (JPEG frames over WebSocket; default target 60 fps / quality 60; adjust `--fps`/`--quality`). No hardware encoding: GDI capture + JPEG encode often caps real fps below the target on 1440p/4K displays - lower `--quality` first, then `--fps`.
- **No auto-update, installer, or Windows service.** The release is a portable folder/zip. Closing the host window hides it to the system tray so the host keeps serving; right-click the tray icon to reopen, copy the link, rotate the PIN, manage paired devices, enable **Start with Windows**, or exit. UI mode is single-instance (launching a second copy just points you to the tray).
- **Host requires Windows** (Win32 `SendInput` + GDI capture). The client is cross-platform.
- **Screen capture needs an active, unlocked desktop session.** Capture uses GDI `BitBlt` in the logged-in user's session; when the Windows session is locked, signed out, or disconnected (for example an RDP session in `Disc` state), frames stop. The client now tells you when the host reports a capture error and otherwise suggests checking that the PC is unlocked after a few seconds; input/pairing still work. Keep the host PC's console session active and unlocked, and remember an RDP session only sees its own desktop, not the physical console of another signed-in user.

---

## Documentation index

| Document | Contents |
| --- | --- |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Frozen wire protocol: HTTP API, WebSocket messages, frame format, key codes, storage contract |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Build contract: components, behavior, repository ownership |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, token/PIN handling, operator controls, synthetic-input caveats |
| [docs/MOBILE.md](docs/MOBILE.md) | Android Studio / Xcode builds, Capacitor sync, LAN cleartext/ATS, signing, troubleshooting |
| [docs/DEPLOY.md](docs/DEPLOY.md) | LAN deployment, Windows firewall, host TLS (`--tls-cert`), reverse proxy, Tailscale, internet warnings |
| [docs/NATIVE.md](docs/NATIVE.md) | Optional NSH + GPUI native TSX spike (experimental, not part of the 0.2.4 deliverable) |
| `qa/REPORT.md` (plus `qa/screenshots/`, `qa/logs/`) | Independent verification report with screenshots and logs (when present) |
