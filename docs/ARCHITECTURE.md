# RiftDesk Architecture & Build Contract (0.2.4)

This file is the working agreement for the build team. `docs/PROTOCOL.md` is frozen; everything else here is a requirement unless marked "suggested".

## Product

**RiftDesk** turns a Windows gaming PC into a private, browser-controlled remote desktop, with a customizable touch/keyboard overlay built for games. The Windows PC runs the host. Android, iOS, and Windows devices connect with the web client (PWA) or the Capacitor native shell.

The overlay is not a gamepad. Every key button injects ordinary PC keyboard scan codes (down/up, multi-key combos, multiple simultaneous holds), mouse buttons inject ordinary mouse buttons, and the "Look" pad / mouse-look mode injects relative mouse motion. No virtual Xbox controller, ViGEm, or gamepad API is involved.

## Repository layout & write ownership

| Path | Owner | Contents |
| --- | --- | --- |
| `docs/PROTOCOL.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md` | lead | Frozen protocol, this contract, threat model. |
| `host/**` | host-engineer | `RiftDesk.sln`, `RiftDesk.Core` (server/input/capture/pairing), `RiftDesk.Host` (WinForms host app + headless CLI), `RiftDesk.Tests` (xUnit), `RiftDesk.InputProbe` (QA/live input probe). |
| `client/**` | client-engineer | React + TypeScript + Vite PWA. All client source, public assets, icons, client tests. |
| `mobile/**`, `scripts/**`, `docs/MOBILE.md`, `docs/DEPLOY.md`, root `README.md` | mobile-release | Capacitor Android/iOS shells, build/run scripts, deployment + mobile docs, README. |
| `qa/**` | qa-engineer | E2E evidence: screenshots, logs, `qa/REPORT.md`, helper scripts. No product source edits (report bugs to owners). |
| `dist/**` | lead (with mobile-release) | Final packaged artifacts. |

Rules: do not edit another owner's files; report issues to the owner or lead. Keep the protocol stable. If the protocol truly must change, tell the lead first and update `docs/PROTOCOL.md`. Use `pwsh` for Windows shell commands. No secrets in logs.

## Host (Windows) - `host/**`

### Projects

- `host/RiftDesk.Core/RiftDesk.Core.csproj` - `net8.0-windows`, class library. ASP.NET Core framework reference, Win32 P/Invoke, screen capture, input injection, pairing, server. No WinForms UI.
- `host/RiftDesk.Host/RiftDesk.Host.csproj` - `net8.0-windows`, WinForms host app + headless mode. References Core. Output exe name `RiftDesk.Host.exe`.
- `host/RiftDesk.Tests/RiftDesk.Tests.csproj` - xUnit tests for Core. Must run with `dotnet test host/RiftDesk.sln -c Release` without touching the real desktop or requiring admin.
- `host/RiftDesk.InputProbe/RiftDesk.InputProbe.csproj` - small console QA tool (see below).

### Required Core behavior

1. **Server / Kestrel**: serves the built web client from a webroot, `/api/*`, and `/ws` exactly as in `docs/PROTOCOL.md`. Default `http://0.0.0.0:47800`; `--port 0` may be used in tests (ephemeral). CORS for API routes. SPA fallback to `index.html` for non-API GETs when the webroot exists. If the webroot is missing, start anyway and serve a clear plain-text/HTML message instead of crashing.
2. **Pairing & tokens** (`PairingService`): 6-digit PIN, 300 s lifetime, rotate on expiry/success/manual, 5-failure/60 s per-IP lockout for 60 s, 10-token cap with oldest eviction, SHA-256 hashed tokens persisted atomically in `<data-dir>/state.json`, constant-time PIN comparison, never log PINs/tokens. Fixed PIN via CLI is for development/QA and never rotates/expires.
3. **Input arbitration** (`InputArbiter`): refcounted key + mouse-button ownership keyed by `(code, owner)` / `(button, owner)`, first-down/last-up injection, duplicate down/up no-ops, per-owner `ReleaseOwner`, `ReleaseAll`, global enable/disable that releases everything, thread-safe. Each connection gets a unique owner prefix so sources never collide across clients.
4. **Windows injection** (`IInputSink` + `WindowsInputSink`): `SendInput` with `KEYEVENTF_SCANCODE` (+ extended flag) for keys, relative mouse with `MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE`, absolute mouse with `ABSOLUTE | VIRTUALDESK` mapped from the captured display to the virtual desktop, buttons and wheel. No gamepad APIs, no ViGEm, no driver install. Process DPI awareness = per-monitor v2 so physical pixel coordinates line up.
5. **Screen capture** (`IScreenSource` + `GdiScreenSource`): GDI BitBlt of the selected display at physical pixels, 32-bit top-down DIB, draw the cursor into the frame, JPEG encode at configured quality. Enumerate displays; default primary; `--display <index>`. Capture must be safe to call repeatedly and dispose GDI handles. Defaults: 60 fps target, JPEG quality 60 (host CLI/config can change; clamp fps 2-60, quality 20-95; actual fps is limited by capture/encode and client acks).
6. **Streaming**: binary frames with the 9-byte header; per-connection seq; at most one unacked frame at a time, 1000 ms ack timeout; capture loop runs only while an authenticated client is connected (or may run always, but must stop cleanly). Never let a slow client block other clients.
7. **Connection lifecycle**: first message `welcome`; client heartbeat watchdog (close 4408 after 25 s without any client message); invalid token rejected with HTTP 401; on close/abort/timeout release all owned input immediately; `releaseAll`; host input toggle broadcasts `{type:"input",enabled}`; disconnect-all; graceful shutdown with `serverShutdown` + 1012 and a global input release. Release must happen even if the socket aborts without a close frame.
8. **Thread safety & disposal**: no unobserved task exceptions; stop/dispose releases input, sockets, timers, GDI resources. Tests must be able to start and stop servers repeatedly on ephemeral ports.
9. **System audio** (`IAudioSource` + `WasapiLoopbackAudioSource`): capture the default playback device via NAudio `WasapiLoopbackCapture`, convert any common mix format (float/int PCM, mono/multi-channel) to stereo 16-bit PCM at the device sample rate, and emit ~20 ms chunks. `/ws/audio` is a dedicated authenticated WebSocket with `audioHello`, raw PCM binary messages, bounded per-listener queues (drop oldest), `audioError`, lazy start on the first listener and stop on the last. Host toggle `SetAudioEnabled` broadcasts `{type:"audio",enabled}` on `/ws`; `--no-audio` disables. Tests inject `Func<IAudioSource>` and use `FakeAudioSource`.
10. **Clipboard** (`IClipboard` + `WindowsClipboard`): on-demand plain-text (`CF_UNICODETEXT`, max 8,192 chars) exchange over `/ws` via `clipboardGet` / `clipboardSet`; replies carry `requestId` echo, `text`/`ok` and error codes (`empty`, `too_large`, `clipboard_disabled`, `clipboard_unavailable`, `invalid_request`). No background monitoring. `--no-clipboard` disables. Tests inject `FakeClipboard`.

### Core seams for tests

Use interfaces so tests never touch the real desktop: `IInputSink` (recording fake) and `IScreenSource` (fake JPEG frames, e.g. 64?48). Real implementations are the defaults. `RiftDeskServer.StartAsync(options, input?, screen?, ct)` returns a running server exposing its bound URLs, pairing service, input arbiter, and connected-client events for the host UI. Suggested API (host-engineer may refine):

```csharp
public sealed class RiftDeskOptions {
    public int Port { get; init; } = 47800;
    public string BindAddress { get; init; } = "0.0.0.0";
    public string? WebRoot { get; init; }
    public string DataDirectory { get; init; } = ...; // %LOCALAPPDATA%\RiftDesk
    public int Fps { get; init; } = 12;
    public int JpegQuality { get; init; } = 60;
    public int DisplayIndex { get; init; } = 0;
    public bool InputEnabled { get; init; } = true;
    public string? FixedPin { get; init; }          // dev/QA only
    public string? TlsCertPath { get; init; }
    public string? TlsCertPassword { get; init; }
}
public sealed class RiftDeskServer : IAsyncDisposable {
    public static Task<RiftDeskServer> StartAsync(RiftDeskOptions options, IInputSink? input = null, IScreenSource? screen = null, CancellationToken ct = default);
    public IReadOnlyList<string> Urls { get; }
    public PairingService Pairing { get; }
    public InputArbiter Input { get; }
    public bool InputEnabled { get; }
    public IReadOnlyList<ConnectedClient> Clients { get; }
    public event Action? ClientsChanged;
    public event Action? PairingChanged;
    public Task DisconnectAllAsync();
    public void SetInputEnabled(bool enabled);
    public Task StopAsync();
}
```

### Host CLI & WinForms UI

The same exe supports UI (default) and headless. Required CLI flags:

```
--headless                 run without UI (QA/automation/dev)
--port <int>               default 47800; 0 = ephemeral (tests)
--bind <ip>                default 0.0.0.0
--pin <6 digits>           fixed dev/QA PIN (never rotates); omit for secure rotating PIN
--webroot <dir>            directory containing index.html/assets
--data-dir <dir>           state/log directory; default %LOCALAPPDATA%\RiftDesk
--fps <int> --quality <int>
--display <index>
--no-input                 start with remote input disabled
--audio / --no-audio       share PC system audio via WASAPI loopback (default on)
--clipboard / --no-clipboard  allow on-demand plain-text clipboard exchange (default on)
--tls-cert <pfx> [--tls-password <pw>]
--ready-file <path>        write {"url":"http://...","pin":"..."} atomically when listening (headless)
--log-file <path>          optional log path
```

Headless must keep running until Ctrl+C/terminated, write the ready file if requested, and log minimally. For automated QA, launching with `--headless --port 47800 --pin 246810 --webroot client/dist --data-dir .riftdesk-data --ready-file .riftdesk-data/ready.json` must be enough. (In headless mode the console output must not be required to discover the port/PIN.) Exiting the process must release all held input (the OS also releases on process exit).

WinForms UI (dark, polished, ~520?700, DPI-aware, fixed or resizable):

- Brand header "RiftDesk" + subtitle "Remote play for your PC".
- Status card: "Waiting for a device" / "1 device connected", list of connected clients (name + short address + connected duration), Disconnect all.
- Connection card: primary LAN URL with a Copy button, big 6-digit PIN with countdown/expiry hint, "New PIN" button, QR code of the primary URL (optional but desired; `QRCoder` NuGet is acceptable).
- Controls: toggle "Allow remote keyboard & mouse" (default ON; turning off releases all input and notifies clients), FPS/quality controls if cheap (restarting streamer is fine), display selector (optional), "Open web client" button, Quit. Closing the window stops the host and releases input (or minimizes to tray; keep it simple: closing exits).
- Host window: "Paired (N)" opens the paired-devices dialog (revoke selected / revoke all); closing the window hides to the tray; tray menu offers Open, Copy link, New PIN, Disconnect all, Paired devices, Start with Windows (`HKCU\...\Run` value `RiftDesk`), Exit. UI mode is single-instance via a named mutex.
- Start server in the background; show clear errors if the port is in use / webroot missing.
- No console window in UI mode. If using `OutputType=WinExe`, headless/QA must still work via `--ready-file` (stdout optional). `dotnet run` in headless can print via attached console; not required for QA.

### QA Input Probe - `host/RiftDesk.InputProbe`

A tiny console app for end-to-end proof, run on the host desktop while the browser client is being tested:

- `--watch --seconds <n> --out <file>`: polls Windows key state (`GetAsyncKeyState`) every ~10 ms for the watched keys (`W, A, S, D, Shift, Ctrl, Space, E, R, F, 1-4, Esc, Tab, LMB, RMB, MMB`) and logs every transition with a timestamp, plus cumulative relative mouse movement (from `GetCursorPos` deltas while a mouse button is held or simply total delta). Example lines: `2026-... DOWN KeyW`, `... UP KeyW`, `... MOUSE_MOVE dx=-14 dy=3`. This lets QA see simultaneous W+Shift+Space held and auto-release on disconnect.
- `--selftest`: creates a focused WinForms test window in the same process, injects a simultaneous W+Shift+Space hold through the real `WindowsInputSink`/`InputArbiter` path, verifies key-downs while held (no premature key-up), releases and verifies key-ups; verifies a relative mouse move changes the cursor by the requested delta. Prints PASS/FAIL lines and exits 0/1. This is the live proof that real PC key events work without a gamepad. It must not require admin. If the desktop is non-interactive, report SKIP clearly instead of hanging.

InputProbe may reference `RiftDesk.Core` (preferred) so it exercises the exact production injection code. It must not be part of the published host's required runtime files unless trivial.

### Host tests (`RiftDesk.Tests`)

At minimum:

- KeyMap: representative codes -> expected scan code + extended flag (W, ShiftLeft, Space, arrows, NumpadEnter, right ctrl, etc.); unknown code rejected; required coverage list from protocol.
- InputArbiter (fake sink): single key down/up; duplicate down ignored; multi-key combo; simultaneous owners/refcount; release owner only; release all; mouse buttons; wheel/relative clamps; disabled input releases and ignores; unknown key ignored; thread-safety smoke.
- Pairing: correct/incorrect PIN, rotation after success, expiry, rate limit (5 failures -> lock, retryAfter), token hashing/persistence across service reload, 10-token eviction, revoke, constant-time compare not testable but code review.
- HTTP/WS integration (in-process, fake sink + fake screen): `/api/hello`; pair; wrong token 401; connect WS; `welcome`; key down/up reaches sink; combo; relative mouse reaches sink; duplicate/multi-source; releaseAll; close socket -> owned keys released; abort socket -> released; heartbeat timeout optional (can use short override); input disabled via server API; reconnect after disconnect. Use `ClientWebSocket` and `HttpClient` against the ephemeral URL.
- Capture smoke (optional, Windows only): `GdiScreenSource` produces a JPEG with SOI/EOI and positive dimensions. Guard so tests pass on a non-interactive desktop if possible.

## Client (web/PWA) - `client/**`

### Stack & scripts

React 18/19 + TypeScript + Vite, plain CSS (no Tailwind required), inline SVG icons (a small icon library such as `lucide-react` is fine), fonts bundled locally via `@fontsource*` (no runtime Google Fonts dependency). Scripts: `dev`, `build` (tsc + vite), `preview`, `test` (Vitest). `npm run build` must produce `client/dist` with `index.html`, assets, manifest, service worker, icons. Use `base: '/'`.

Vite dev proxy: `/api` and `/ws` -> `http://127.0.0.1:47800` (`ws: true`) so `npm run dev` works with a host on the default port.

### Visual direction

Midnight-glass gaming console, not a generic admin dashboard:

- Background: deep navy/ink (`#070b12` to `#0c1320`) with a faint grid/aurora glow.
- Surfaces: `#0e1622` / `#131d2b`, 1px borders `rgba(255,255,255,.08)`, 16-22px radii, soft shadows.
- Accents: lime `#c8ff4d` (primary/active), cyan `#5ce1e6` (info/look), hot pink `#ff5c8a` (danger/aim), amber for warnings. Text `#f2f6fb`, muted `#8d9cae`.
- Type: Space Grotesk (or similar geometric sans) for UI, JetBrains Mono for PIN/key labels/telemetry.
- Brand mark: a compact "portal + keycap" SVG; wordmark "RiftDesk". App icons: 192/512 PNG + maskable + apple-touch-icon, generated from the mark.
- Motion: subtle, fast (120-220 ms); respect `prefers-reduced-motion`.
- The remote game screen must stay the visual hero during a session: overlay buttons are glassy, semi-transparent keycaps with crisp labels, strong lime pressed state/glow, no giant opaque panels.

### Screens & behavior

**Boot / Connect**

- On load, probe `GET /api/hello` on the current origin. If it is a RiftDesk host, run in same-origin mode: show "Connect to this PC", host name, and the PIN form; when a stored token exists, validate it via `/api/status` and present the paired-device card with a one-click Connect action (and Forget this device). If `/api/hello` is not RiftDesk (e.g. Capacitor bundle), show the remote-host form: address (default `http://192.168.1.20:47800` placeholder; normalize `host` -> `http://host:47800`, keep explicit scheme/port), PIN, client name (optional), recent hosts.
- Pair via `POST /api/pair`, store token under `riftdesk.token.<origin>`, open WS. Friendly errors: wrong PIN (401), rate limited with countdown (429), host unreachable, invalid address. "Forget this device" clears the stored token for the host.
- The PIN is never logged/stored. Do not use `alert()`/`prompt()`; use inline errors and custom modals/toasts.
- Connect screen should be attractive and responsive (desktop split layout, single column on phones) and mention that the PIN is shown on the PC.

**Session**

- Full-viewport dark stage. Top toolbar (safe-area aware): brand/host status dot, host name, latency (ping RTT) and optionally fps; controls: Keyboard capture toggle, Mouse look toggle, Overlay toggle, Edit layout, Fullscreen (hide if unsupported), Settings, Disconnect. On narrow screens collapse to icons with aria-labels/tooltips; toolbar must not cover critical overlay keys.
- Canvas displays binary frames (createImageBitmap -> drawImage); aspect-preserving and letterboxed; last frame stays on disconnect. Canvas has a transparent input layer for absolute mouse/touch input. Show a subtle "waiting for first frame" state.
- A disconnect overlay ("Connection lost. All keys were released.") with Reconnect and Back to connect. On socket close, blur, `visibilitychange` hidden, or pagehide: release every locally held input; stop look/capture modes; close socket deliberately on pagehide/visibility hidden (mobile background) so the host releases immediately. Reconnect is manual (button); no silent auto-reconnect that could leave state confusing.
- `serverShutdown` / close 1012: same disconnected state.
- Ping every 4 s; show RTT. On pong, update latency.

**Keyboard capture (normal PC keyboard)**

- Toolbar toggle "Capture keyboard". While on: window `keydown`/`keyup` forward `e.code` to the host with source `"kbd"`; `e.repeat` ignored; supported keys call `preventDefault()`; ignore events originating in inputs/textareas/contenteditable. Track held codes locally; release all on toggle-off, window blur, visibility hidden, pagehide, socket close, and when the host disables input. Esc is forwarded (the user exits capture via the toolbar button; if pointer lock is active, Esc first exits pointer lock).
- On host `{type:"input",enabled:false}`: clear all local holds, show a "Host paused remote input" banner, ignore new holds; when re-enabled, banner clears (held keys are not restored). 
- Visual indicator when capture is on ("Keyboard captured").

**Overlay**

- Toggleable, on by default, persisted. Layouts: at least two built-ins - "FPS Twin-Thumb" (default) and "WASD Essentials" - plus user layouts. Every button/controls is a percentage-positioned item in a viewport-relative overlay layer (above the canvas, below the toolbar/panels).
- Item types: `key` (label + keys[] combo), `mouse` (label + button left/right/middle), `look` (relative mouse pad). Schema:
  ```ts
  type OverlayItem = {
    id: string; type: 'key' | 'mouse' | 'look'; label: string;
    x: number; y: number; w: number; h: number;       // percent of viewport
    keys?: string[];                                    // key type
    button?: 'left' | 'right' | 'middle';               // mouse type
    color?: 'lime' | 'cyan' | 'pink' | 'amber' | 'violet';
    fontSize?: number;                                  // px-ish, clamped
  };
  type Layout = { id: string; name: string; items: OverlayItem[]; opacity?: number };
  type LayoutStore = { version: 1; activeLayoutId: string; layouts: Layout[] };
  ```
- **Key buttons**: pointerdown captures the pointer, sends `down` for every key in `keys` with one shared source `pad:<itemId>:<pointerId>`; pointerup/pointercancel/lostpointercapture sends `up` for those keys with the same source. Multiple fingers can hold multiple buttons at once, so W + Shift + Space are three independent holds and stay down together. A combo button (e.g. Shift+W) holds all of its keys while pressed. Do not rely on click events. Visual pressed state per item while any pointer holds it. Use pointer capture plus window-level fallbacks; `touch-action: none`, no text selection, no context menu/long-press callout. Buttons must be large enough for thumbs (~44px min).
- **Mouse buttons**: same press/release semantics, sending mouse down/up with a shared source.
- **Look pad**: on pointerdown capture, track per-pointer last position; on pointermove compute integer deltas, apply sensitivity, keep fractional remainder so slow drags are not lost, send `{type:"mouse",action:"moveRel",dx,dy}`. No key/mouse-button ownership. Support multi-touch (one finger on look pad, others on buttons). Should feel like a trackpad for FPS camera.
- **Absolute remote pointer**: when Mouse look is off and the user interacts with the remote canvas itself (not overlay), send normalized `mouse move` + button down/up with source `"canvas"`. Mouse hover moves may be throttled (~60 Hz via rAF) and only sent when pointer type is mouse; touch = move + left down/up. Show a custom reticle/cursor dot at the last touch position if helpful.
- **Mouse look (pointer lock)**: when toggled on, clicking the remote canvas requests pointer lock (if available). While locked, `mousemove` movementX/Y x sensitivity -> `moveRel`; mouse down/up/wheel -> host mouse buttons/wheel with source `"lock"`; overlay is not clickable while locked. Exit lock via Esc; toolbar toggle exits. If pointer lock is unavailable (iOS), the toggle is disabled/hidden with an explanation to use the Look pad. When look mode is on and pointer lock is not active, show an instruction chip "Click the screen to lock the mouse" (clicking without lock should still request it).
- **Sensitivity**: global setting 0.2-5.0 (default 1.0), applied to look-pad and pointer-lock deltas; persist. Do not apply on the host (host applies raw deltas).

**Layout editor**

- Opens from the toolbar; pauses overlay input (items become draggable, no remote events), disables keyboard capture while open, and dims/keeps the live remote screen visible. On close, resume normal overlay behavior and release any editor holds.
- Select item by tap/click; drag to move (pointer events, works with mouse and touch); resize via a visible bottom-right handle (at least 8px touch target); update percentages live and clamp to viewport (0-100, min 5% size). Show a selection outline and a small label. Avoid drag/resize conflict.
- Side panel (desktop right; mobile bottom sheet / collapsible panel): layout selector, New layout, Duplicate, Rename, Delete (not the last layout), Add Key button, Add Mouse button, Add Look pad, global overlay opacity, Reset built-ins, Export JSON (download), Import JSON (file picker and/or paste modal with validation and clear errors). 
- Selected item inspector: label, color palette, font size (key/mouse), key binding for key buttons via "Record keys" (listen to keydown while focused, collect held modifier codes + latest non-modifier key, allow 1-5 keys; show chips; also offer a quick key picker for common keys), mouse button select, delete item. A recorded combo example: hold Shift and press W -> `["ShiftLeft","KeyW"]`, label defaults to "Shift+W" if unchanged.
- Every change auto-saves to `riftdesk.layouts.v1` (debounced or immediate) and shows a saved indicator. Export/import uses the same schema with validation; reject malformed imports without destroying current layouts.
- Editor usable on a phone landscape viewport and desktop. Keep panel width at most 360px on desktop; avoid covering the entire overlay area when possible; the toolbar and editor header must remain accessible.

**Settings**

- Sensitivity slider, overlay opacity (mirrors editor), maybe "tap canvas = left click" toggle, and a "Release all keys" panic button in the session (always available, e.g. in settings/toolbar overflow). Keep it simple. Do not expose host settings that don't exist.

**PWA / mobile**

- `manifest.webmanifest` (name RiftDesk, short_name RiftDesk, standalone, dark theme, icons), service worker caching the app shell for offline launch (never cache `/api` or `/ws`). Register only in production builds. Apple touch icon + `apple-mobile-web-app-capable`; viewport-fit=cover; safe-area CSS; `overscroll-behavior: none`; prevent pull-to-refresh/zoom while in session; orientation hint in portrait ("Rotate for the full overlay") that does not block use. Fullscreen request via `requestFullscreen` where available; try `screen.orientation.lock('landscape')` in a try/catch.
- Client must work when loaded from a Capacitor bundle origin (no same-origin host): it must not assume `/api/hello` exists. Use absolute host URLs for fetch/WS. Normalize host URL; support `http://` and `https://` (ws/wss derived). Token storage keyed by host origin.
- No runtime network dependencies besides the host (fonts/icons bundled). Target current Chrome, Edge, Safari 16+, Firefox; iOS Safari 16+ pointer events. Build output must work on Windows browsers.

**Client tests (Vitest)**

- Protocol: frame header parse (kind/seq/width/height/jpeg), host URL normalization, ws URL derivation, ack/ping formatting.
- Input state manager: held keys per source, multi-source refcount, key combo down/up, release-all on disconnect/blur, ignore duplicate releases, mouse button holds, look-pad fractional accumulator, keyboard capture repeat handling.
- Layout store: defaults valid, bounds clamping, import validation (valid + malformed), active layout, persistence round-trip.
- Component smoke tests if cheap (connect screen renders; editor adds item) - not required if DOM setup is costly. Prefer testing pure logic.

## Mobile shells - `mobile/**` (mobile-release)

- Capacitor 6/7 project with `webDir: "../client/dist"`, app id `com.riftdesk.app`, app name RiftDesk. Add Android and iOS platforms. Android: cleartext traffic enabled for LAN HTTP hosts (document the risk); iOS: ATS allows arbitrary loads for LAN HTTP hosts (document); dark status bar/background; portrait+landscape supported. Native shells only load the bundled web client; they do not embed the host.
- Scripts: `npm install`, `npm run sync` (build client, copy, cap sync), `npm run android:add` / `ios:add` (if platforms are not checked in) and build instructions. Check in the generated `android/` and `ios/` projects if feasible (they are generated text files). Do not attempt to build APKs/IPAs if the SDK/Xcode is unavailable; document exact build commands. The web/PWA path must remain fully functional.
- `scripts/build.ps1`: one command to install/build client, run tests, publish the host self-contained win-x64 single-file exe into `dist/RiftDesk-Host-win-x64/` with `wwwroot`, and zip it. Also `scripts/run-host.ps1` (dev/QA headless or UI) and `scripts/dev.ps1` if useful. Scripts must be idempotent and fail loudly on errors. Keep `client/dist` copy in publish output: the published exe must run standalone from its folder.
- README: product overview, feature checklist, quick start (Windows host -> phone/PC browser), controls, pairing/security, dev setup, build, tests, mobile native build, limitations. Docs MOBILE + DEPLOY: native build steps, HTTPS/TLS, Tailscale/LAN, firewall note (Windows Defender Firewall prompt / allow port 47800).

## QA - `qa/**` (qa-engineer)

Independent verification, no product-source edits. Evidence to capture under `qa/`:

1. Host starts headless from the built/published output; `GET /api/hello`; pair with the displayed PIN; connect WS; frames arrive and the browser shows the live desktop.
2. Overlay + real input: use the browser client + `RiftDesk.InputProbe --watch` (or the published equivalent) to prove key-down/up for W, Shift, Space, a combo button, mouse buttons, and relative mouse movement from the Look pad. If multi-touch cannot be automated with the available browser, use the app's keyboard capture to hold W+Shift+Space simultaneously and separately verify overlay combo buttons + unit tests; state exactly what was verified how.
3. Auto release: hold a key/button through the overlay, then close the tab / kill the socket / background the page; probe shows the key-up with no stuck key. Test host input pause and disconnect-all if feasible.
4. Layout editor: add/delete/duplicate, drag + resize, record a combo binding, save, reload persistence, export/import, reset; screenshots.
5. Responsive: desktop and phone-sized viewport screenshots (at least 390?844 portrait and 844?390 landscape if the browser allows); editor usable.
6. Security: wrong PIN rejected, token invalid rejected, host pause blocks input, revoke/disconnect-all works, no PIN/token in host logs.
7. Report `qa/REPORT.md`: pass/fail per requirement, exact reproduction, evidence paths, and unresolved issues. Screenshots under `qa/screenshots/`.

## Definition of done

- `dotnet test host/RiftDesk.sln -c Release` green; `npm test` + `npm run build` in `client` green.
- Published `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` starts and serves the client; a browser pairs and sees the live screen.
- Live input proof: keys W+Shift+Space held/released and relative mouse via production injection path; host auto-release on socket drop proven by tests and E2E.
- Overlay supports simultaneous holds, combos, mouse buttons, look pad/relative mouse; layout editor supports customization + persistence + import/export.
- PWA installable shell + Capacitor Android/iOS projects generated; docs explain build/run, HTTPS, and known limitations honestly.
- QA report with evidence; unresolved limitations stated in README (e.g., anti-cheat/raw-input games may reject synthetic input; no audio/file transfer/clipboard; iOS/Android native builds require macOS/Android SDK).
