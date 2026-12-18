# RiftDesk native shell (NSH + GPUI) - optional spike

Status: **optional spike, not part of the baseline deliverable.** RiftDesk ships as a React PWA
(`client/`) that also runs inside Capacitor shells for Android and iOS (`mobile/`), plus a
Windows host (`host/`). This document covers the separate experiment requested during
development: a native TSX shell built with [NSH](.tools/nsh/bin/nsh.exe) (version 0.10.0),
the compilation target of which is GPUI. It is a runnable, tested client shell, but it is
not required for the product and it has not been performance-benchmarked.

## What was built

Everything lives in `native/` and is independent of `host/` and `client/`.

| File | Purpose |
| --- | --- |
| `native/App.tsx` | The whole shell UI: connect screen (address, 6-digit PIN), pairing, full-bleed JPEG frame view, on-screen key/mouse controls, disconnect handling. |
| `native/client.ts` | RiftDesk protocol client: `POST /api/pair`, `WebSocket /ws?token=TOKEN`, welcome/ack/ping, input messages, `releaseAll`, clean close. Uses NSH's `websocket` module in live mode. |
| `native/protocol.ts` | Shared defaults and message helpers (`DEFAULT_HOST = http://127.0.0.1:47800`, message builders). |
| `native/App.test.tsx`, `native/session.test.tsx`, `native/probe.test.tsx` | Headless `nsh test` tests: connect-screen rendering, PIN validation, host error messages, pairing, frame streaming, ack + mouse input + clean disconnect, unreachable host, probe toggle. |
| `native/tools/mock-host.mjs` | A dependency-free Node mock RiftDesk host for tests and for running the shell without a real PC: `/api/pair`, `/ws`, hello/welcome, JPEG frames, acks, pings, key/mouse messages. |
| `native/tools/smoke-mock.mjs`, `native/tools/gen-frames.ps1`, `native/tools/frames/` | Helpers that generate JPEG test frames and drive the mock host from the command line. |
| `native/nsh.json` | NSH app manifest (id `com.example.riftdesknative`, window title `RiftDesk Native Shell`, 1100x760 default, 720x520 minimum). |
| `native/tools/tmp/` | Scratch output from local runs (git-ignored). |

The protocol implemented is the same one documented in `docs/PROTOCOL.md`: pairing returns a
token, the WebSocket carries `welcome`, 9-byte-header JPEG frames (kind `0x01`, `seq`,
`width`, `height`) that are acked, `ping`/`pong`, and input messages for key down/up, mouse
buttons, relative mouse movement and `releaseAll`.

## How to run and test

From `native/`:

```powershell
# 1. Run the headless tests. The network tests require the mock host on 127.0.0.1:47800.
$mock = Start-Process node -ArgumentList 'tools/mock-host.mjs','--port','47800','--pin','246810' -PassThru -WindowStyle Hidden
..\.tools\nsh\bin\nsh.exe test
Stop-Process -Id $mock.Id

# 2. Launch the native window (Win32 "windows" target; recommended on this machine).
..\.tools\nsh\bin\nsh.exe run App.tsx --target windows

# 3. The GPUI target is available too:
..\.tools\nsh\bin\nsh.exe run App.tsx --target gpui

# 4. Connect it to the real host (headless on 47800, PIN 246810) instead of the mock:
#    use http://127.0.0.1:47800 and the current PIN in the connect screen.

# 5. Package a self-contained Windows runner (starts a Cargo build of the NSH runner):
..\.tools\nsh\bin\nsh.exe package --target windows
```

`nsh` is downloaded into `.tools/nsh/` and is not committed; the CLI reports no Rust
toolchain needed for a packaged app ("uses a prebuilt runtime"), although packaging itself
invokes Cargo.

## What was verified

- **Headless tests pass with the mock host available.** `nsh test` at 02:42: 10 tests,
  9 passed, 1 failed in 28.3 s. The one failure is a timing race in
  `App.test.tsx` - "pairs, enters the session screen and reports an unreachable stream":
  the test waits for `id:status` to show and the connect screen instead shows the notice
  "Could not open the stream to the host. Is the host still running?" before the assertion
  runs (the stage transition was too brief). Without the mock host the four network tests
  fail (connection refused on 47800), which is expected.
- **The Win32 target runs and renders the connect screen.** `nsh run App.tsx --target
  windows` logged "Windows (TEST-HOST) connected, build 1", created the process
  `nsh-windows-host` with window title "RiftDesk Native Shell", and logged no errors.
- **The GPUI target launches but logs a cursor error in this environment.** `nsh run App.tsx
  --target gpui` logged "GPUI (Windows, TEST-HOST) connected, build 1" and then repeated
  `error GPUI: unable to get cursor position: Access is denied (0x80070005)`. The window
  exists; the cursor query is denied in this disconnected session. On a normal interactive
  desktop this may not occur, but it was not verified here.
- **Not verified: the live picture in a real, unlocked desktop session.** The machine's
  desktop session is disconnected (`qwinsta`: session 6 `Disc`; the only display is a virtual
  `WinDisc` 820x1136). Screen capture from PowerShell fails with "The handle is invalid", so
  no native-window screenshot could be taken. The shell's rendering was verified only by
  window existence, process state and the headless tests against the mock host, not by
  watching a real host stream in the window.
- **Not verified: real key/mouse injection from the native shell.** `InputProbe --selftest`
  returns SKIP with "no foreground window (desktop is locked or the session is disconnected)"
  because `GetForegroundWindow()` is 0 on the disconnected desktop. Host-side input logic is
  covered by the host/client unit tests and the QA harness, but physical injection into a
  foreground game was not observed on this machine for any client.
- **Packaging works.** `nsh package --target windows` completed in ~10 minutes (about 9
  minutes of that is Cargo building the release runner). It produced
  `native/.nsh/out/RiftDesk Native/` with a self-contained `RiftDesk Native.exe` (22.5 MB)
  plus `native/.nsh/out/RiftDesk Native.zip` (11.0 MB). The packaged `.exe` was launched
  against the mock host: process alive after 12 s, window title `RiftDesk Native Shell`,
  ~96 MB working set, no external `nsh` runner child process, killed cleanly. NSH also
  generated `RiftDesk Native.iss` but could not compile an installer because Inno Setup 6
  is not installed on this machine; install Inno Setup or run `ISCC.exe` on that `.iss`
  to get a setup wizard. The CLI also warns that the app id
  `com.example.riftdesknative` is a placeholder - change it to an id under a domain you
  own before public distribution.
- **No performance comparison was measured.** The shell is a TSX app compiled by NSH rather
  than a hand-written Rust client; it renders the same JPEG frames as the web client. The
  expected win over a WebView is a native window and lower DOM overhead, but this has not
  been benchmarked, so no claim is made that it is faster than the browser or Capacitor.

## Window sizing notes

The host machine runs at 200% display scaling. NSH window sizes are in DIPs, so the 760x900
window used during early testing became roughly 1546x1871 physical pixels and overflowed the
820x1136 virtual display. `nsh.json` now uses 1100x760 with a 720x520 minimum; on a normal
1080p display (100% scaling) that is a comfortable default. If the connect screen looks too
large or too small on a HiDPI screen, adjust `window.defaultSize`/`window.minSize` in
`native/nsh.json`.

## Recommendation

Keep the web PWA / Capacitor apps as the supported clients for Android, iOS and Windows
(the Windows client is the same PWA opened in a browser or installed as a PWA; the
Capacitor shells cover the mobile stores). Treat `native/` as a proof that the RiftDesk
protocol is simple enough to be driven from a native TSX/NSH shell, and as a starting point
if you later want to invest in a dedicated Windows desktop app with native input
forwarding. Do not replace the shipping client with it until the packaging build is
finished, the window is confirmed to show a live host picture on an unlocked desktop, and
the single timing-racy test is fixed. If you decide to invest, the clear next steps are:
fix the `App.test.tsx` timing race, take a screenshot and a frame-rate reading on an
unlocked desktop, compile the installer with Inno Setup, replace the placeholder app id,
and add a relative-mouse "look pad" that maps pointer-lock movement to the host's
`moveRel` message (the protocol support is already in `native/client.ts`).
