# RiftDesk QA Report — independent verification (task-5)

Owner: qa-runner (took over task-5 from qa-engineer).
Date: 2026-12-18 (local, Asia/Hong_Kong). Scope: QA read-only against product code; all harnesses, logs and screenshots live under `qa/`. No files outside `qa/**` were modified by QA.
Test hosts were always started by QA on port 47801 with PIN 246810, data dirs under `qa/tmp/`. All QA hosts have been stopped; no `RiftDesk.Host` process is left running.

## Environment limitation (read this first)

> **Update 2026-12-18 23:07–23:15 (lead):** the interactive desktop was Active again (`rdp-tcp#0 <user>`, session 2); live input injection and a final-dist protocol run were re-verified. See **Addendum — live re-verification when the desktop became Active** at the end. This section keeps the limitations that applied during the earlier 10:05–10:41 verification window.

The interactive Windows desktop session (session 6, `<user>`) disconnected (`qwinsta` → `Disc`) during the final verification window (~10:18 onward) and was still `Disc` at report time. Consequences:

- GDI `CopyFromScreen` in session 6 throws `The handle is invalid`; the host's screen capture (`host/RiftDesk.Core/Capture/GdiScreenSource.cs`) therefore produced **0 binary frames** while `Disc` (raw WS probe: welcome `display 986x736`, 0 frames in 5 s). Host protocol logic (welcome/ack/ping) still worked; only capture failed.
- `RiftDesk.InputProbe.exe --selftest` returned `SKIP no foreground window (desktop is locked or the session is disconnected); real input was not injected` (exit 0). Recorded in `qa/logs/inputprobe-selftest-final.log`; the earlier `qa/logs/inputprobe-selftest.log` (02:43) was the same SKIP. The probe watch log from the 03:16 run (`qa/logs/probe-watch.log`) contains only start/end headers, zero events.
- Therefore **frame-dependent protocol tests (group D) and real OS-level input injection could not be re-verified on the final code**. Earlier live evidence exists from when the desktop was Active (10:04: `qa/screenshots/06-session-live-desktop-1440x900.png`; `qa/logs/browser-e2e-overlay.json` initial `streaming=true, outLen=11924`; the 10:05 protocol run parsed real frames — see P1 below).
- `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` (10:06:46, SHA-256 `F475F55D...`) **does contain the host PIN-validation fix** (it is the build after the fix; the previous dist was the 03:01 build), and the lead smoke-tested that exact published exe at 10:31 on port 47806 (headless, bind 127.0.0.1, `--webroot client\dist`): `POST /api/pair` with `{"pin":"12345"}` and `{"pin":"12ab56"}` → `400 {"error":"invalid_request","message":"pin must be a 6-digit string."}`; `{"pin":"246810"}` → `200` with token + `hostName TEST-HOST`. QA itself did not capture a `build-ps1.log`; the smoke evidence is the lead's and is recorded under protocol/defects below.

## Build artifacts verified

| Artifact | Size | mtime | SHA-256 |
|---|---|---|---|
| `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` | 171,725,042 B | 2026-12-18 10:06:46 | `F475F55DAA706EB33BE13F6CB0558B4A3A070D8BA9437A6749D855201AC46B78` |
| `dist/RiftDesk-Host-win-x64.zip` | 72,243,281 B | 2026-12-18 23:18:52 | `8985D5DC379EF494B42D349D8A1B94BF4EC578D25D71CE69AB6401C8B5CC666B` |
| `client/dist/index.html` | 1,512 B | 2026-12-18 10:33:39 | `67C203D0E9C4D0FFCA52CEF0DC227089128EF3A3274426179623661251D745E3` |
| `dist/RiftDesk-Host-win-x64/wwwroot/index.html` | 1,512 B | 2026-12-18 10:06:32 | `67C203D0E9C4D0FFCA52CEF0DC227089128EF3A3274426179623661251D745E3` |

- Zip has 21 entries: `RiftDesk.Host.exe`, `README.md`, and `wwwroot/` (index.html, manifest.webmanifest, sw.js, assets `index-BA76D27O.js` 340 kB + `index-BXnHS3uk.css` 50 kB + fonts, icons icon-192/512, maskable-512, apple-touch-icon, favicon-32, icon.svg). Full listing: `qa/logs/artifacts.txt`.
- The client bundle names are identical between the fresh `npm run build` (10:33) and `dist/.../wwwroot` (10:06), so the web client in `dist` matches current `client/dist`.
- Mobile: `mobile/android` and `mobile/ios` Capacitor projects plus `mobile/capacitor.config.ts` are present; no Gradle/Xcode build was run (out of scope per TEST-PLAN "Not claimed"). `native/` spike directory exists.
- **Dist freshness:** the published dist exe (10:06:46, SHA-256 `F475F55D...`) is the build after the host PIN-validation fix (the prior dist was the 03:01 build). The lead smoke-tested this exact exe at 10:31 on port 47806: `{"pin":"12345"}` → `400 invalid_request` ("pin must be a 6-digit string."), `{"pin":"12ab56"}` → `400` same, `{"pin":"246810"}` → `200` with token + `hostName TEST-HOST`. No `qa/logs/build-ps1.log` was captured by QA.

## Test suite runs (independent, by QA)

| Command | Result | Log |
|---|---|---|
| `dotnet test host/RiftDesk.sln -c Release` | **128 passed, 0 failed**, exit 0 | `qa/logs/dotnet-test-final.log` |
| `npm test` in `client/` | **8 files / 110 tests passed**, exit 0 | `qa/logs/npm-test-final.log` |
| `npm run build` in `client/` | **✓ built in 678 ms**, exit 0; `dist/` emitted | `qa/logs/npm-build-final.log` |
| `RiftDesk.InputProbe.exe --selftest` | **SKIP** — no foreground window (desktop Disc); real input not injected, exit 0 | `qa/logs/inputprobe-selftest-final.log` |

Note: the client test count is now 110 (earlier reported 101); tests were added by the client owner since then.

## Protocol conformance (harness + results)

Harness: `qa/protocol/e2e-protocol.mjs`, `qa/protocol/wsraw.mjs`, runner `qa/run-protocol.ps1`. Latest complete run: `qa/logs/protocol-final-main.json` (2026-12-18 10:05 local, base `http://127.0.0.1:47803`, `slow=true`, old dist host) and `qa/logs/protocol-final-restart.json` (restart phase). Counts: **30 PASS, 2 FAIL, 5 SKIP** (main) and **1 PASS** (restart).

Passing evidence highlights (all copied from the JSON details):

- **A** hello shape (`version=0.1.0 hostName=TEST-HOST pairing=true pinLength=6`), CORS GET/OPTIONS, static webroot + SPA fallback, `/api/unknown` 404, manifest/sw.js 200.
- **B** malformed JSON → 400 `invalid_request`; wrong PIN → 401 `invalid_pin`; per-IP lockout: 5×401 then 429 `rate_limited` `retryAfterSeconds=60`; lockout is per-IP (127.0.0.5 pairs while 127.0.0.3 locked); success clears failure counter; lockout expires after ~61 s → 200; 10-token cap evicts oldest (11th pair evicts #1, #2..#11 valid); token 43-char base64url; empty/64-char `clientName` accepted.
- **C** `/api/status` valid token 200 (`display` + `inputEnabled=true`); missing/invalid/malformed token 401; WS upgrade with bad token → HTTP 401 (3 cases); valid query token → 101 + welcome (`stream 12fps/q60 inputEnabled=true clientId=c-1`); `Authorization: Bearer` accepted.
- **D (messages)** ping→pong echoes `t`; unknown type ignored (socket open); malformed JSON → `error(bad_message)`, socket stays open; >16 KiB text → error, stays open; fragmented text (2 fragments) reassembled; unknown fields ignored.
- **F** silent socket closed with **4408 after ~25 s**; ping every 4 s keeps socket alive >28 s (7 pings ponged, RTT ~30 ms).
- **G** `state.json` 2624 B stores only SHA-256 token hashes (no raw token, no PIN); host log 1010 B has no raw token, no `token=`, no PIN. **Restart phase: token issued before host restart works on `/api/status` and `/ws` after restart.**
- **H** pause: releases 3 held keys, both sessions get `input{enabled:false}`, `/api/status` inputEnabled=false, 4 later input msgs ignored, releaseAll+ping OK, resume restores KeyW; disconnect-all: both sockets closed 1000/1000, held A+Shift released, token stays valid, reconnect OK; graceful shutdown: `serverShutdown` + close 1012, held W+Space released, host exits in 47 ms.

The two FAILs and their status:

1. **B — `pair: bad field shapes -> 400`** (host defect): short PIN and non-digit PIN returned `401 invalid_pin` instead of `400 invalid_request` (protocol doc: 400 = bad field lengths). Owner fixed `HandlePairAsync` in `host/RiftDesk.Core/Server/RiftDeskServer.cs` (PIN must be 6 ASCII digits, else 400); `dotnet test` = 128 passed (verified independently above). Host-side fix confirmed by lead's 10:31 smoke test of the published dist exe on port 47806: `{"pin":"12345"}` → `400 invalid_request` ("pin must be a 6-digit string."), `{"pin":"12ab56"}` → `400` same, `{"pin":"246810"}` → `200` token + `hostName TEST-HOST`. **Harness group-B re-verification is PENDING** (full harness not re-run after the fix; no dist rebuild is needed).
2. **D — `frames: first frame header/JPEG valid`** (harness bug, not host): `waitBinaries()` returns entries `{kind,at,binary}`; test D#1 passed the entry object into `parseFrame()` → `binary frame too short: undefined`. Fixed in `qa/protocol/e2e-protocol.mjs:626-627` (`const [entry] = await waitBinaries(s, 1, 8000); const f = parseFrame(entry.binary); ...`). **Re-run PENDING** — requires an Active desktop session because the host cannot capture while session 6 is `Disc`.

SKIPs: rotation test (fixed-PIN host, `--expect-rotation` not set); 3 frame ack-flow tests (dependent on D#1); persistence in main phase (run in restart phase → PASS). Note: the 10:05 result set has **no group E results** (probe/real-input-dependent tests); `probe-watch.log` for the 03:16 run contains no events. So endpoint-level auto-release on raw socket drop/abort is **not** independently evidenced by the probe; release-on-pause, release-on-disconnect-all and release-on-shutdown are PASS, and client-side auto-release (settings open, release-all, pointer/key handling) is verified in the browser run below.

## Browser E2E (visible browser via bcdp_* tools)

Evidence details: `qa/logs/browser-e2e-session-final.json` (10:28–10:33 session, host pid 41596 bin exe on 47801), `qa/logs/browser-e2e-layout-drag.json`, `qa/logs/browser-e2e-layout-persist.json`, `qa/logs/browser-e2e-overlay.json` (earlier 10:05 run). Screenshots in `qa/screenshots/`.

Window/device setup: CDP `Emulation.setDeviceMetricsOverride` 1440x900 (desktop) and 390x844 + touch emulation maxTouchPoints 5 (mobile). WS.send hook recorded client→host JSON.

- **Connect screen renders (desktop 1440x900 / mobile 390x844):** PASS. Reload shows connect screen (`connect-screen`, `host-card`, `token-connect` "Connect", `pair-again-pin` "Pair again with a PIN"); mobile screenshot `02-connect-mobile-390x844.png`, desktop `03-connect-desktop-1440x900.png`/`01-...`.
- **PIN pairing works:** PASS (mobile 390x844). Clicked "Pair again with a PIN" → `pin-input` (maxLength 6, inputmode numeric), typed `246810` (value `246810`), clicked `pin-submit` "Pair & connect" → session connected, RTT "1 ms", 19 overlay items. Screenshot `12-pin-entry-mobile-390x844.png`. Desktop pairing uses the same UI; desktop connect screen captured earlier.
- **Live screen frames appear:** PASS earlier when desktop was Active — `qa/screenshots/06-session-live-desktop-1440x900.png` (10:04); `qa/logs/browser-e2e-overlay.json` initial `streaming=true`, `outLen=11924`; protocol run at 10:05 parsed valid JPEG frames. **NOT re-verified after 10:06/10:18** because session 6 went `Disc` (stage shows "Waiting for the host's screen…", `data-streaming=false`). To confirm on the final build: Active desktop + current dist exe (10:06:46, contains the PIN fix).
- **Overlay simultaneous holds W+Shift+Space:** PASS on mobile 390x844 (screenshot `13-overlay-holds-mobile-390x844.png`): 3 touch points at `fps-w (55,317)`, `fps-shift (37,544)`, `fps-space (87,544)` → messages `{"type":"key","action":"down","code":"KeyW","source":"pad:fps-w:2"}`, `ShiftLeft` (`pad:fps-shift:3`), `Space` (`pad:fps-space:4`); overlay items `[fps-w, fps-shift, fps-space]` had `data-pressed=true`. On `touchEnd`: `up` for all three, `pressed=[]`. Desktop 1440x900 holds: earlier run screenshot `07-overlay-holds-desktop-1440x900.png` + `qa/logs/browser-e2e-overlay.json` (10:05, old dist host); not re-run today. **Host-side OS key state was not observed with InputProbe** (selftest SKIP / empty watch log) — the evidence is the client→host protocol messages, plus the protocol harness's own host-state checks (which are probe-independent for release counts).
- **Relative mouse look:** PASS (desktop 1440x900). `toggle-look` → pointer lock acquired on `[data-testid="stage"]` (`lookBtnClass "tb-btn is-on"`); mouse moves produced `{"type":"mouse","action":"moveRel","dx":-262,"dy":366}`, then `dx:60,dy:50`, `dx:20,dy:20`; Escape released pointer lock and button reverted. Mobile look-pad drag not separately recorded in final run.
- **Keyboard capture:** PASS (desktop 1440x900). `KeyQ` down/up → `{"type":"key","action":"down","code":"KeyQ","source":"kbd"}` + up. After clicking `toggle-capture` off (`tb-btn`), `KeyE` down/up produced **no** messages; toggled back on. (Capture only when connected/welcomed/input enabled, not editing/settings.)
- **Layout editor drag/add/save/reload:** PASS. Add: earlier run added an F key (`item-mxsd35pk-12ht40`) → 19 items persisted after reload (screenshots `08-layout-editor-desktop-1440x900.png`, `09-layout-persisted-desktop-1440x900.png`). Drag: pointer-down on `fps-e` and moved +120/+64 px → style `left 24%→32.49%`, `top 26%→33.83%`; localStorage `riftdesk.layouts.v1` layout "FPS Twin-Thumb" immediately saved `x:32.49, y:33.83` (autosave); screenshot `14-layout-editor-dragged-desktop-1440x900.png`. "Done" closes editor (`overlayItems 19`); page reload → connect screen → `token-connect` → connected (RTT 1 ms, 19 items); reopening editor shows `fps-e` `32.49%/33.83%` and untouched `fps-w 8%/26%` (screenshot `15-layout-persisted-after-reload-desktop-1440x900.png`). Not exercised in the final runs: delete, duplicate, resize handles, combo recording, export/import, reset, new layout.
- **Release-all panic:** PASS (desktop 1440x900). Settings modal scrolled to Safety (`release-all` button visible at y≈770) — screenshot `10-release-all-settings-desktop-1440x900.png`; clicking "Release all inputs" sent `{"type":"releaseAll"}`. Auto-release safety: holding `KeyQ` (captured keyboard down) then opening Settings produced `key up KeyQ` + `{"type":"releaseAll"}`; Escape closed Settings, session stayed connected.
- **Reconnect:** PASS. Reload flow above: connect screen → token connect → connected. Earlier run captured the disconnect/veil and resumed states: `15-reconnect-veil-desktop-1440x900.png`, `16-reconnect-resumed-desktop-1440x900.png` (10:18, bin host).
- **Responsive:** 1440x900 and 390x844 captured; 844x390 landscape not tested.

## Acceptance criteria verdicts

| # | Criterion | Verdict | Evidence / note |
|---|---|---|---|
| D1 | `dotnet test -c Release` green | **PASS** | 128 passed, 0 failed — `qa/logs/dotnet-test-final.log` |
| D2 | `npm test` + `npm run build` green | **PASS** | 110 tests passed; build ✓ — `qa/logs/npm-test-final.log`, `qa/logs/npm-build-final.log` |
| D3 | Published dist exe starts/serves client; browser pairs; live screen | **PASS (dist fresh; live-frame re-check pending Active session)** | Dist has exe (10:06:46, contains PIN fix) + full wwwroot + 21-entry zip; lead smoke-tested the published exe at 10:31 on port 47806 (`12345`/`12ab56` → 400 invalid_request, `246810` → 200 token); earlier dist host (10:04–10:05) served the client and browser showed live frames (`06-...png`, `browser-e2e-overlay.json`). Live-frame check on an Active session still pending. |
| D4 | Live input proof (W+Shift+Space, relative mouse via production injection path) | **NOT VERIFIED (environment)** | `inputprobe-selftest-final.log` = SKIP (no foreground window, desktop Disc); `probe-watch.log` empty. WS→client message evidence exists (browser run); real SendInput unproven. |
| D5 | Host auto-release on socket drop | **PARTIAL** | Release on pause / disconnect-all / graceful shutdown PASS in protocol H; socket-drop/abort auto-release test is absent from the 10:05 result set (group E not run, probe unavailable); heartbeat 4408 close PASS. |
| D6 | Overlay simultaneous holds, combos, mouse buttons, look pad / relative mouse | **PARTIAL** | Mobile 390x844 3-finger W+Shift+Space down/up PASS (screenshot 13, messages); desktop 1440x900 holds from earlier run (07); relative mouse look PASS with pointer lock; combos/mouse-button/look-pad-drag/host OS-level key state not all re-verified. |
| D7 | Layout editor add/delete/duplicate, drag+resize, record combo, save, reload, export/import, reset | **PARTIAL** | add, drag, autosave, Done, reload persistence PASS (screenshots 08, 09, 14, 15; logs); delete/duplicate/resize/combo/export-import/reset not exercised. |
| D8 | Responsive 1440x900, 390x844 (+ 844x390) | **PASS (2 of 3)** | screenshots 01–16; landscape 844x390 not captured. |
| D9 | Security: wrong PIN 401 + lockout 429/retryAfterSeconds, token rejection, pause blocks input, disconnect-all, no PIN/token in logs/state | **PASS** | protocol-final-main B/C/G/H; state.json hash-only; log clean; restart token persistence PASS (`protocol-final-restart.json`) |
| D10 | PWA installable shell + Capacitor Android/iOS projects | **PARTIAL** | manifest/sw/icons in client/dist & wwwroot (artifacts.txt); `mobile/android`, `mobile/ios`, `capacitor.config.ts` present; native builds not compiled (per plan not claimed) |
| D11 | QA report with evidence, limitations stated | **PASS** | this file |
| P1 | Protocol conformance (hello, pair, welcome, frames, ack, input, heartbeat, close) | **PARTIAL — 30 PASS / 2 FAIL / 5 SKIP (10:05 run)** | B malformed-shape FAIL fixed host-side: 128 unit tests + lead's 10:31 smoke of the published exe (`12345`/`12ab56` → 400); D#1 harness bug fixed at `qa/protocol/e2e-protocol.mjs:626-627`. **One clean harness re-run pending (B malformed-shape on fixed host, D frames/ack need an Active desktop); dist rebuild is no longer a blocker.** All other groups pass (details above). |
| P2 | Token persistence across host restart | **PASS** | `qa/logs/protocol-final-restart.json` (10:05 run): token valid on `/api/status` and `/ws` after restart |

## Defects / observations reported (fix status)

1. **Host — pair field validation** (fixed by lead; verified by 128 dotnet tests; harness re-check pending). Malformed PIN shapes (short, non-digit) returned `401 invalid_pin` instead of `400 invalid_request`. Fix: `RiftDeskServer.cs` `HandlePairAsync` requires 6 ASCII digits.
2. **QA harness — D#1 frame parsing** (fixed in `qa/**`, 10:09). `waitBinaries` entry object passed to `parseFrame`; now uses `entry.binary`. Re-run pending.
3. **Release — dist artifact freshness** (CLOSED, not a defect). `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` (10:06:46, SHA-256 `F475F55D...`) is the build after the host PIN fix; lead's 10:31 smoke test of the published exe on port 47806 confirmed `{"pin":"12345"}` → `400 invalid_request` ("pin must be a 6-digit string."), `{"pin":"12ab56"}` → `400` same, `{"pin":"246810"}` → `200` token + `hostName TEST-HOST`. No `qa/logs/build-ps1.log` captured (QA did not run `build.ps1`; artifacts inspected directly).
4. **Client observation (low, unconfirmed in final build)** — `client/src/Session.tsx` (~409–454): on phase `disconnected` the `streaming` state is not reset (set `false` only when a connect effect starts, ~363), so `data-streaming` could remain "true" behind the disconnect veil. Observed earlier as `streaming=false` after reload while disconnected; not reproduced as a user-visible bug. Suggest owner review; not fixed by QA.
5. **QA harness/inventory gap** — `qa/TEST-PLAN.md` lists `qa/browser/e2e-browser.mjs` + `qa/run-browser.ps1`, which do not exist; browser E2E was driven via bcdp snippets and JSON logs (`qa/logs/browser-e2e-*.json`). Not a product defect.
6. **InputProbe selftest** — SKIP in both recorded runs (desktop locked/disconnected); real input path unproven (D4 gap).

## Honest gaps / what remains to confirm

- Active desktop session 6 required for: (a) one clean re-run of `qa/protocol/e2e-protocol.mjs` (main + restart) on the current dist exe to confirm B malformed-shape → 400 and D frames/ack flow PASS after the harness fix; (b) browser live-frame check + desktop overlay hold re-check on the current build.
- `scripts/build.ps1` log not captured by QA (artifacts inspected directly: exe hash, wwwroot bundle match, 21-entry zip); dist freshness confirmed by lead's 10:31 smoke test.
- InputProbe selftest + probe-watch with an unlocked desktop (real SendInput proof, D4).
- Not exercised: layout duplicate/delete/resize/combo/export-import/reset; 844x390 landscape; native mobile builds.
- Auto-release on raw socket drop/abort at the endpoint level (probe-based group E) — not in the final result set.

## Addendum — live re-verification when the desktop became Active (lead, 2026-12-18 23:07–23:15)

The earlier `Disc` limitation was lifted: `qwinsta` at 23:07 showed `>rdp-tcp#0 <user> 2 Active`. On that Active desktop the lead ran the Release `RiftDesk.InputProbe.exe --selftest` and a full `qa/run-protocol.ps1 -Slow -Tag protocol-final2` against the final dist host (`dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe`, mtime 10:06:46, SHA-256 `F475F55DAA706EB33BE13F6CB0558B4A3A070D8BA9437A6749D855201AC46B78`). At 23:15 `GetCursorPos` returned error 5 again, so these results apply to that Active window; the capture limitation above still holds whenever the session is locked or disconnected.

Housekeeping at 23:18: the README in `dist/` and in the zip was one edit behind the repo README (it lacked the capture-limitation bullet added at 10:41). The lead copied the current README into `dist/RiftDesk-Host-win-x64/README.md` and replaced the `README.md` entry in the zip in place (still 21 entries, exe bytes unchanged); the new zip size/hash are in the table above. `qa/logs/artifacts.txt` remains the earlier 10:03 snapshot and is not updated.

### Live input (D4) — now PASS on hardware

- First selftest run (`qa/logs/inputprobe-selftest-active.log`): exit 1 only because the relative-mouse direction check failed (injected dx=40 dy=25 produced cursor delta -54,+96); all nine keyboard checks passed.
- Two immediate reruns (`qa/logs/inputprobe-selftest-active-1.log`, `inputprobe-selftest-active-2.log`): exit 0, `RESULT PASS all live input checks passed`; cursor moved 182,114 and 183,114 for injected (40,25) — same sign and non-zero (Windows pointer acceleration ~4.5x). The single early mouse-direction failure matches concurrent pointer activity (see ambient-mouse note below) and did not reproduce.
- Observed by Windows `GetAsyncKeyState` through the production `WindowsInputSink`: W (scan 0x11), Shift (0x2A), Space (0x39) all down; all 3 held simultaneously in the arbiter (still held after 270 ms); all 3 up; `SendInput` failures 0. This closes the previous "real hardware injection unproven" gap (D4, defect observation 6, honest gap 3).

### Protocol run on the final dist host — 42 PASS / 5 FAIL / 2 SKIP (main), 1 PASS (restart)

Evidence: `qa/logs/protocol-final2-run.log`, `protocol-final2-main.json`, `protocol-final2-restart.json`, `probe-watch-protocol-final2.log`, `host-protocol-final2.log`. By group: A 3 pass, B 10 pass (PIN-shape -> 400 now PASS on the fixed dist host), C 5 pass, D 10 pass (frames + ack flow PASS on the final build; first frame 820x1136), E 10 pass / 2 fail, F 2 pass, G 2 pass, H 0 pass / 3 fail; restart persistence 1 pass. SKIPs: fixed-PIN rotation, and persistence in the main phase (run in the restart phase).

New PASS evidence includes E: real key down/up, simultaneous W+Shift+Space, duplicate-down no-op, multi-source refcount, releaseAll; all three mouse buttons; graceful socket close releases 3 held keys; abrupt TCP abort releases all 3 within ~1 s; closing one client does not release another client's key. D: first frame / valid JPEG header, ack gating, 8-frame sequence, 1 fps unacked fallback, ping and message edge cases.

The five FAILs, and why they are not product regressions:

1. **E `mouse relative moveRel dx=-14 dy=3`**: observed `(-18,4)` vs expected (-14,3) ±3 — Windows pointer acceleration on the live desktop (same effect as the selftest's 40,25 -> 182,114). Direction and forwarding are correct; the harness's exact-delta tolerance is environment-sensitive.
2. **E `moveRel clamp ±2048`**: the host applied the clamped ±2048; Raw Input total was (334,-506), below the >1500 assertion because the Active display was 820x1136 (`System.Windows.Forms.Screen.PrimaryScreen.Bounds`) and the pointer reached the screen edge. Not evidence against the clamp; the harness cannot observe the full 2048 delta on that display.
3. **H `pause`**: the test saw only four ambient `MOUSE_MOVE` deltas (`(-4,3),(-16,6),(-7,20),(-1,13)`) during the paused window; no KeyE/KeyR/LMB events. An idle 12-s `InputProbe --watch --seconds 12` with NO host recorded 46 `MOUSE_MOVE` lines in bursts (`qa/logs/inputprobe-watch-idle-2314.log`), proving external pointer activity on the live desktop. The test asserts zero physical events of any kind, so this is environment noise. The pause assertions before it passed (3 keys released; both sessions got `input{enabled:false}`; `/api/status inputEnabled=false`).
4. **H `disconnect-all`** and 5. **H `shutdown`**: cascade from #3. The pause test threw before issuing resume, leaving the host paused; the next tests' "held before" key-downs were therefore never injected (no DOWNs seen), and they failed before reaching their own host commands. In the 10:05 run H pause / disconnect-all / shutdown all passed. This run did not re-verify resume, disconnect-all or shutdown.

Net: the core hardware input path is now verified, and the final-dist protocol run improved from the earlier 30 PASS / 2 FAIL / 5 SKIP to 42 PASS / 5 FAIL / 2 SKIP with all B and D tests passing. The remaining harness failures are pointer-acceleration / screen-edge / ambient-mouse limitations of a live desktop, not fixed product defects. Items listed above as not exercised in the 10:05 run remain not re-tested unless stated here.
