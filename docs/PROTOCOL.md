# RiftDesk Wire Protocol v1

Status: **v1** (additive, backward-compatible). The Windows host (`host/RiftDesk.Core`) and every client must follow this document. Any change requires updating this file first. Additive features (such as the `/ws/audio` channel below) are optional for older hosts/clients and are negotiated via `welcome`.

RiftDesk is LAN-first. The host serves the web client itself, so the same origin is used for HTTP, WebSocket, and static assets. Native Capacitor builds talk to the same HTTP/WebSocket API from `http://localhost` / `capacitor://localhost`, so all `/api/*` responses include permissive CORS headers.

## 1. Discovery and pairing (HTTP)

Default host port: **47800**. Base URL: `http://<host>:47800` (or `https://` when TLS is configured).

### `GET /api/hello`

Public, unauthenticated, safe to call cross-origin.

```json
{
  "service": "riftdesk",
  "version": "0.3.0",
  "hostName": "DESKTOP-ABC",
  "pairing": true,
  "pinLength": 6
}
```

`Content-Type: application/json`. A client uses this to detect "I was served by a RiftDesk host" (same-origin mode).

### `POST /api/pair`

Request:

```json
{ "pin": "042817", "clientName": "Chrome on Windows" }
```

`pin` is a 6-digit string. `clientName` is trimmed, 1-64 printable characters (the host falls back to `"Remote client"` if empty).

Success `200`:

```json
{ "token": "<43-char base64url>", "hostName": "DESKTOP-ABC", "version": "0.2.4" }
```

The token is shown to the client exactly once. The host stores only `SHA-256(token)`.

Errors:

| Status | Body | Meaning |
| --- | --- | --- |
| 400 | `{ "error": "invalid_request", "message": "..." }` | Malformed JSON or bad field types / lengths. |
| 401 | `{ "error": "invalid_pin", "message": "..." }` | Wrong or expired PIN. Counts as a failed attempt. |
| 429 | `{ "error": "rate_limited", "message": "...", "retryAfterSeconds": 60 }` | Too many failed PIN attempts from this IP. |
| 503 | `{ "error": "pairing_disabled", "message": "..." }` | Pairing temporarily disabled by the host. |

Pairing rules:

- PIN: 6 random decimal digits, lifetime **300 seconds**, rotated automatically on expiry, on every successful pairing, and when the host operator clicks "New PIN".
- Brute-force guard: after **5 failed attempts from one IP within 60 seconds**, reject that IP for **60 seconds** (`429`). A successful pairing clears the failure counter for that IP.
- Tokens: 32 random bytes, base64url without padding (43 chars). At most **10** active tokens; adding an 11th evicts the oldest token. Tokens persist across host restarts; PINs never persist.
- Token comparison uses hashes and a constant-time comparison where practical.
- PINs and tokens are never written to logs.

### `GET /api/status?token=<token>`

Authenticated preflight, useful for native clients and for validating a stored token before opening a socket.

Success `200`:

```json
{
  "hostName": "DESKTOP-ABC",
  "version": "0.3.0",
  "display": { "width": 1920, "height": 1080 },
  "inputEnabled": true,
  "audio": true,
  "clipboard": true
}
```

Invalid/revoked token: `401 { "error": "unauthorized" }`. `audio` reports whether the host is currently sharing system audio on `/ws/audio`; `clipboard` reports whether on-demand clipboard text exchange is allowed.

### CORS

`/api/hello`, `/api/pair`, and `/api/status` support `OPTIONS` preflight and return:

- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: GET, POST, OPTIONS`
- `Access-Control-Allow-Headers: Content-Type, Authorization`

## 2. Realtime channel (WebSocket)

```
ws://<host>:47800/ws?token=<urlencoded token>
```

- The token may also be supplied as `Authorization: Bearer <token>`.
- Invalid, missing, or revoked token: the upgrade is rejected with HTTP **401** (no WebSocket is established).
- One WebSocket carries both screen frames (binary) and control messages (text JSON).
- Text messages are UTF-8 JSON objects with a `type` field. Unknown `type` values are ignored. Unknown fields are ignored.
- Maximum inbound text message size: **16 KiB**. Oversized or malformed JSON produces an `error` message; it does not close the connection unless abuse persists.
- Server-side ASP.NET request logging is configured at Warning level so token-bearing URLs are not written to logs.

### 2.1 Server -> client messages

Immediately after the upgrade the host sends `welcome`:

```json
{
  "type": "welcome",
  "hostName": "DESKTOP-ABC",
  "version": "0.3.0",
  "display": { "width": 1920, "height": 1080 },
  "stream": {
    "fps": 60,
    "quality": 60,
    "codecs": ["h264", "jpeg"],
    "activeCodec": "jpeg",
    "encoder": "DXGI Desktop Duplication · JPEG",
    "captureBackend": "DXGI Desktop Duplication"
  },
  "inputEnabled": true,
  "audio": true,
  "clipboard": true,
  "clientId": "c-3"
}
```

`display` is the captured display's physical pixel size. All absolute mouse coordinates are relative to this display. `audio` is `true` when the host operator has system audio sharing enabled (older hosts omit it; clients treat omission as `true` and handle `/ws/audio` failures gracefully). `clipboard` is `true` when the host allows on-demand clipboard text exchange (older hosts omit it; clients treat omission as `true`).

Other server messages:

```json
{ "type": "pong", "t": 1730000000123 }
{ "type": "input", "enabled": false }
{ "type": "audio", "enabled": false }
{ "type": "error", "code": "bad_message", "message": "..." }
{ "type": "serverShutdown" }
```

- `pong` echoes the client's `t` value.
- `input` is pushed whenever the host operator enables/disables remote input. When `enabled` is `false`, all held remote keys/buttons have already been released and further key/mouse input is ignored. `releaseAll` and `ping` still work.
- `audio` is pushed on every session socket whenever the host operator turns system audio sharing on/off. When `false`, existing `/ws/audio` listeners are closed and clients must stop reconnecting until it becomes `true` again.
- **Stream status**: right after `welcome` the host sends `{ "type": "stream", "ok": true, "message": null }`, and pushes `{ "type": "stream", "ok": false, "message": "..." }` whenever screen capture starts failing (and `ok: true` when it recovers). Clients should surface `message` instead of showing an endless "waiting for screen" state, and show a hint after a few seconds without frames (check that the PC is unlocked and the host is LIVE).
- `serverShutdown` is best-effort before the host closes sockets with code `1012`.

### 2.2 Screen frames (server -> client, binary)

Two frame kinds share the WebSocket binary stream:

#### Kind `0x01` — JPEG (default for legacy clients)

9-byte big-endian header followed by JPEG bytes (`FF D8 ... FF D9`):

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 1 | Frame kind: `0x01` |
| 1 | 4 | `seq`: uint32, starts at 1 per connection, wraps after 2^32-1 |
| 5 | 2 | `width`: uint16, pixel width |
| 7 | 2 | `height`: uint16, pixel height |
| 9 | n | JPEG bytes (`FF D8 ... FF D9`) |

#### Kind `0x02` — H.264 Annex-B (negotiated via `streamConfig`)

14-byte big-endian header followed by Annex-B NAL units (`00 00 00 01` start codes; keyframes include SPS + PPS + IDR):

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 1 | Frame kind: `0x02` |
| 1 | 4 | `seq`: uint32, strictly increasing per connection |
| 5 | 2 | `width`: uint16, even encoded pixel width |
| 7 | 2 | `height`: uint16, even encoded pixel height |
| 9 | 1 | `flags`: bit 0 (`0x01`) = `KEYFRAME`, bit 1 (`0x02`) = `RESET` (reconfigure decoder) |
| 10 | 4 | `timestampMs`: uint32, monotonic presentation timestamp in milliseconds |
| 14 | n | H.264 Annex-B NAL units |

Flow control:
- **JPEG:** the host pipelines up to **2** unacknowledged frames so Wi-Fi/Tailscale RTT does not throttle FPS to `1000 / RTT`.
- **H.264:** each client has a bounded ordered queue of 8 frames. If a slow client overflows, the queue is flushed and the host emits a fresh IDR keyframe so reference frames are never corrupted.
- Unchanged desktop frames are skipped (0% encode CPU & bandwidth while idle).

#### Stream negotiation (`streamConfig` / `requestKeyframe` / `streamCodec`)

Client -> server:

```json
{ "type": "streamConfig", "codec": "h264", "preset": "gaming", "fps": 60, "bitrateKbps": 10000, "quality": 70, "maxWidth": 1920, "maxHeight": 1080 }
{ "type": "requestKeyframe" }
```

- `codec`: `"auto" | "h264" | "jpeg"`. Legacy clients that never send `streamConfig` stay on JPEG (`0x01`).
- `preset`: `"gaming" | "balanced" | "text"`.
- `maxWidth` / `maxHeight`: `0` = native display resolution; otherwise aspect-preserving downscale cap.

Server -> client notification on codec/encoder/resolution change:

```json
{ "type": "streamCodec", "codec": "h264", "encoder": "AMD H.264 (HW)", "width": 1920, "height": 1080, "fps": 60, "bitrateKbps": 10000, "quality": 60, "hardware": true }
```

If no `ack` arrives within **1000 ms**, the host may send the next JPEG frame anyway. The client should ack every frame it receives, including frames it drops while the page is hidden.

### 2.3 Client -> server messages

All input messages carry a `source` string (1-80 chars) identifying the local input owner. It is required for `key` and mouse `down`/`up`, and ignored for other actions. Examples: `"kbd"`, `"canvas"`, `"lock"`, `"pad:btn-fire:3"` (button id + pointer id). The host namespaces the source per connection; two clients may both use `"kbd"` safely.

#### Key events

```json
{ "type": "key", "action": "down", "code": "KeyW", "source": "kbd" }
{ "type": "key", "action": "up", "code": "KeyW", "source": "kbd" }
```

- `code` is a W3C `KeyboardEvent.code` (physical key), e.g. `KeyW`, `ShiftLeft`, `Space`, `Digit1`, `ArrowUp`, `Numpad0`.
- The host maps codes to set-1 scan codes and injects **real keyboard scan-code events** via `SendInput` (`KEYEVENTF_SCANCODE`, with `KEYEVENTF_EXTENDEDKEY` where required). No virtual gamepad or Xbox controller is used.
- A button with modifiers holds every key in its combo (e.g. `ShiftLeft` + `KeyW`) under the same source.
- **Ownership/refcount semantics:** the host tracks the set of sources currently holding each code.
  - First `down` for a code sends exactly one physical key-down.
  - A duplicate `down` for the same `(code, source)` is a no-op (OS auto-repeat is not synthesized).
  - `up` removes that source. The physical key-up is sent only when the last source for that code is gone.
  - `up` for a source that does not hold the code is a no-op.
  - Unknown/unsupported `code` values are ignored (optional `error` with `code: "unsupported_key"`).
- Key events are dropped while host remote input is disabled.

#### Mouse events

Absolute move (normalized to the captured display, origin top-left, clamped to 0..1):

```json
{ "type": "mouse", "action": "move", "x": 0.512, "y": 0.334 }
```

The host maps this onto the captured display's physical bounds and injects an absolute move across the virtual desktop (`MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`).

Relative move (FPS camera control):

```json
{ "type": "mouse", "action": "moveRel", "dx": -14, "dy": 3 }
```

- `dx`/`dy` are integers; values are clamped to **+/-2048** per message.
- The host injects relative movement (`MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE`). This is ordinary PC mouse motion, so games see mouse-look rather than a right analog stick.
- Relative moves are not refcounted and do not require a source. They are dropped while remote input is disabled.

Mouse buttons:

```json
{ "type": "mouse", "action": "down", "button": "left", "source": "pad:fire:2" }
{ "type": "mouse", "action": "up", "button": "left", "source": "pad:fire:2" }
```

`button` is `left`, `right`, or `middle`. Buttons use the same ownership/refcount rules as keys, including auto-release.

Wheel:

```json
{ "type": "mouse", "action": "wheel", "deltaY": -120 }
```

`deltaY` is in Windows wheel units (120 per notch), clamped to +/-1200.

#### Ack, release-all, ping

```json
{ "type": "ack", "seq": 17 }
{ "type": "releaseAll" }
{ "type": "ping", "t": 1730000000123 }
```

- `releaseAll` releases every key and mouse button owned by this connection (all sources) immediately. The connection stays open.
- The client sends `ping` every **4 seconds** and measures RTT from the matching `pong`. The host closes connections that send no message at all for **25 seconds** with close code **4408**.

### 2.4 Automatic release on disconnect

This is a hard safety requirement and is enforced on the **host**, independently of the client:

- When a WebSocket closes, faults, times out, or is aborted, the host releases every key and mouse button owned by that connection, in LIFO order per owner.
- Keys/buttons still owned by another source (another overlay button, the physical keyboard capture, or another client) stay held.
- Releasing a key emits exactly one physical key-up if and only if no owner remains.
- On host shutdown, disable-input toggle, or `Disconnect all`, the same global release runs.
- Clients must also release their local holds and send `up`/`releaseAll` on pointer cancel, lost pointer capture, window blur, `visibilitychange` to hidden, page hide, keyboard-capture toggle-off, and socket close. This is best-effort; the host rule above is authoritative.

### 2.5 Close codes

| Code | Meaning |
| --- | --- |
| 1000 | Normal close (client navigated away / disconnected). |
| 1012 | Host is restarting or shutting down. |
| 4408 | Heartbeat timeout (no client message for 25 s). |

Auth failures are rejected at the HTTP upgrade with 401, not with a WebSocket close code.

### 2.6 System audio channel (`/ws/audio`)

System audio travels on its own WebSocket so continuous sound never competes with screen-frame acks or input on `/ws`:

```
ws://<host>:47800/ws/audio?token=<urlencoded token>
```

- Authentication is identical to `/ws` (query `token` or `Authorization: Bearer`). Invalid/revoked tokens get HTTP **401**. The upgrade is rejected with **503** (`audio_disabled` / `shutting_down`) when the host is not sharing audio or is stopping.
- **Lazy capture:** the host starts Windows WASAPI loopback capture of the default playback device when the first audio listener connects, and stops it when the last listener disconnects or the host operator turns audio sharing off. Capture failure (for example no playback device) is reported on the socket, never to `/ws`.
- **First message (text):** `audioHello` advertises the stream format:

```json
{ "type": "audioHello", "sampleRate": 48000, "channels": 2, "bitsPerSample": 16, "chunkMs": 20, "format": "s16le" }
```

- **Then (binary):** every binary message is one chunk of raw **interleaved stereo signed 16-bit little-endian PCM** at `sampleRate` (the device mix rate, typically 48000 or 44100 Hz), with no header. Chunks are ~`chunkMs` (20 ms) long; 48000 Hz stereo is ~3.8 KB per chunk (~1.5 Mbit/s). The client schedules chunks through Web Audio (60 ms jitter-buffer lead recommended).
- **Backpressure:** each listener has a bounded queue of 8 chunks (~160 ms). When a listener falls behind, the host drops the oldest queued chunks instead of buffering latency. Clients never send messages on this socket.
- **Errors:** if capture cannot start or stops unexpectedly (device unplugged, etc.), the host sends `{ "type": "audioError", "message": "..." }` and closes the socket normally (1000). The client may retry later.
- Audio is **receive-only**; the client has no microphone upload and no audio input message exists.
- Turning sharing off on the host closes every audio listener with **1000** and pushes `{ "type": "audio", "enabled": false }` on each `/ws` session socket.

### 2.7 Clipboard text exchange (on-demand, on `/ws`)

Clients can exchange plain text with the host clipboard on demand; nothing is monitored or streamed automatically.

Client → server:

```json
{ "type": "clipboardGet", "requestId": "cb-1" }
{ "type": "clipboardSet", "text": "hello", "requestId": "cb-2" }
```

Server → client replies (the same `/ws` socket; `requestId` is echoed when the client supplied a string):

```json
{ "type": "clipboard", "text": "hello", "error": null, "truncated": false, "requestId": "cb-1" }
{ "type": "clipboard", "text": null, "error": "empty", "truncated": false, "requestId": "cb-3" }
{ "type": "clipboardSet", "ok": true, "error": null, "requestId": "cb-2" }
```

- Text is limited to **8,192 characters**. `clipboardGet` truncates longer host clipboard text and sets `"truncated": true`; `clipboardSet` rejects longer input with `"error": "too_large"` and leaves the host clipboard unchanged.
- Error codes: `empty` (host clipboard has no text), `clipboard_disabled` (host started with `--no-clipboard` or disabled it), `too_large`, `clipboard_unavailable` (the host clipboard is locked by another app), `invalid_request` (missing `text`).
- Only `CF_UNICODETEXT` plain text is exchanged. Images, files, and clipboard history are never read or written.
- Hosts that do not support clipboard exchange ignore the message types; clients should time out unanswered requests (recommended: 3.5 s).

## 3. Supported key codes

The host maps physical `KeyboardEvent.code` values. The authoritative table lives in `host/RiftDesk.Core/Input/KeyMap.cs`. Required coverage for the current protocol:

- Letters `KeyA`-`KeyZ`; digits `Digit0`-`Digit9`; `Backquote`, `Minus`, `Equal`, `BracketLeft`, `BracketRight`, `Backslash`, `Semicolon`, `Quote`, `Comma`, `Period`, `Slash`, `IntlBackslash`.
- `Escape`, `Tab`, `CapsLock`, `Enter`, `Backspace`, `Space`, `Insert`, `Delete`, `Home`, `End`, `PageUp`, `PageDown`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`.
- `ShiftLeft`, `ShiftRight`, `ControlLeft`, `ControlRight`, `AltLeft`, `AltRight`, `MetaLeft`, `MetaRight`, `ContextMenu`.
- `F1`-`F12`, `NumLock`, `ScrollLock`.
- `Numpad0`-`Numpad9`, `NumpadAdd`, `NumpadSubtract`, `NumpadMultiply`, `NumpadDivide`, `NumpadDecimal`, `NumpadEnter`.

Keys are injected as scan codes so games that read physical keys or DirectInput/Raw Input-style keyboard state see normal PC keys. Keyboard-layout-dependent printable characters (e.g. accented letters) are intentionally not synthesized; bind physical key codes.

## 4. Client storage contract

The web client is local-first. It never sends layout data to the host. Suggested keys (client may add others):

- `riftdesk.token.<normalizedOrigin>` - pairing token.
- `riftdesk.layouts.v1` - `{ "activeLayoutId": "...", "layouts": [ ... ] }`.
- `riftdesk.overlay.enabled`, `riftdesk.sensitivity`, `riftdesk.recentHosts`.
- `riftdesk.audio.enabled` (default `true`), `riftdesk.audio.volume` (`0..1`, default `0.8`), `riftdesk.keepAwake` (default `true`).
- `riftdesk.touchMode` - `direct` (default; touch = absolute move + press at the touched point) or `touchpad` (relative cursor drag via `moveRel`, tap = left click, hold = left button, two fingers = wheel).

Layout JSON is versioned and validated on import. Coordinates are percentages of the overlay viewport (0-100).

## 5. Security model (summary)

- Pairing proves the user can see the host screen (6-digit PIN shown only on the host UI).
- Possession of a pairing token grants screen view and (unless the host operator has disabled remote input) full keyboard/mouse control. Treat tokens like passwords.
- LAN HTTP/WS is unencrypted by default for zero-configuration use. For untrusted networks use `--tls-cert` (PFX) on the host, or put the host behind a trusted TLS reverse proxy / Tailscale Serve. See `docs/SECURITY.md`.
- The host UI shows connected clients, lets the operator pause remote input, regenerate the PIN, disconnect active clients, toggle system audio sharing, and manage paired devices (per-device revoke and revoke all). Revocation removes the stored token hash and closes any live connection authenticated with it; the client's next request gets 401.
- System audio is captured (WASAPI loopback of the default playback device) only while the operator has sharing enabled **and** at least one paired, connected client is listening. Audio goes only to authenticated sessions over the same connection as the screen; it is never recorded or written to disk by RiftDesk.
- Clipboard text is read from (`clipboardGet`) or written to (`clipboardSet`) the host clipboard only when an authenticated paired client explicitly asks; there is no background clipboard monitoring. Use `--no-clipboard` to disable it entirely. Clipboard content is relayed to the requesting client only and is never logged or persisted.
- The host never creates or uses a virtual Xbox/gamepad device.
