# RiftDesk QA Test Plan (independent verification)

Owner: qa-engineer. Scope: read-only against product code; all harnesses/scripts/logs/screenshots live under `qa/`.
Test host is always one QA started itself: port **47801**, fixed PIN **246810**, data dir `qa/tmp/data`, webroot `client/dist`. Never touches the lead's or another agent's host.

## Evidence map (docs/ARCHITECTURE.md "Definition of done" + QA evidence list)

| # | Requirement / criterion | How verified | Evidence |
|---|---|---|---|
| D1 | `dotnet test host/RiftDesk.sln -c Release` green | run independently, record counts | `qa/logs/dotnet-test.log` |
| D2 | `npm test` + `npm run build` in `client` green | run independently, record counts + dist files | `qa/logs/npm-test.log`, `qa/logs/npm-build.log` |
| D3 | Published `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` starts and serves the client; browser pairs and sees live screen | `scripts/build.ps1` run; exe + wwwroot + zip inspection; launch published exe headless; browser E2E | `qa/logs/build-ps1.log`, `qa/screenshots/*` |
| D4 | Live input proof: W+Shift+Space held/released, relative mouse via production injection path | `InputProbe --selftest` (real SendInput, focused window); harness + probe `--watch` for WS-driven keys; browser overlay + probe | `qa/logs/inputprobe-selftest.log`, `qa/logs/probe-watch.log` |
| D5 | Host auto-release on socket drop | harness tests: graceful close, abrupt TCP destroy, watchdog 4408, pause-input, disconnect-all, shutdown | `qa/logs/protocol-main.json` |
| D6 | Overlay simultaneous holds, combos, mouse buttons, look pad/relative mouse | browser E2E with CDP multi-touch (pointer events) + probe log; fallback: keyboard capture + unit tests (state exactly what) | screenshots + `qa/logs/probe-watch.log` |
| D7 | Layout editor add/delete/duplicate, drag+resize, record combo, save, reload persistence, export/import, reset | browser E2E desktop + phone viewport | screenshots |
| D8 | Responsive 1440x900, 390x844 portrait (+ 844x390 landscape if possible) | browser viewport emulation | screenshots |
| D9 | Security: wrong PIN 401 + lockout 429/retryAfterSeconds, token rejection, pause blocks input, disconnect-all, no PIN/token in logs/state | harness groups B, C, G, H | `qa/logs/protocol-main.json`, `protocol-restart.json` |
| D10 | PWA installable shell + Capacitor Android/iOS projects generated | inspect `client/dist` manifest/sw/icons; `mobile/` presence | `qa/logs/artifacts.txt` |
| D11 | QA report with evidence; unresolved limitations stated | `qa/REPORT.md` | this repo |
| P1 | Protocol: hello shape, pair, welcome, binary JPEG header/valid JPEG, ack flow, key/mouse/releaseAll, heartbeat, close codes | `qa/protocol/e2e-protocol.mjs` (raw WS client) | `qa/logs/protocol-*.json` |
| P2 | Token persistence across host restart | harness phase `restart` | `qa/logs/protocol-restart.json` |

## Harness inventory
- `qa/protocol/wsraw.mjs` - raw RFC6455 client (TCP abort without close frame, malformed/oversized/fragmented frames, HTTP status of rejected upgrade, Authorization header).
- `qa/protocol/e2e-protocol.mjs` - conformance harness (groups A hello/static, B pair/rate-limit/token-cap, C auth/welcome, D frames/ack/JSON robustness, E input via probe, F heartbeat/watchdog, G secrets-at-rest, H host controls, restart persistence).
- `qa/run-protocol.ps1` - starts dedicated host (47801) + InputProbe `--watch`, runs main + restart phases, stops both.
- Browser E2E: `qa/browser/e2e-browser.mjs` + `qa/run-browser.ps1` (or bcdp_script snippets) at 1440x900 and 390x844, screenshots in `qa/screenshots/`.

## Not claimed
- Real Win32 input is only claimed where `InputProbe` observed OS-level key/mouse events.
- iOS/Android native builds are not built here (no macOS/Android SDK assumed); only project presence is checked.
- Anti-cheat/raw-input game compatibility is out of scope (stated limitation).
