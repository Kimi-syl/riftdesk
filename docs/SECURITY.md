# RiftDesk Security Notes

RiftDesk gives a remote device the same keyboard and mouse a person sitting at the PC would have. Treat pairing tokens like passwords and the host like an unlocked desktop.

## Default posture (0.2.2)

- The host binds `0.0.0.0:47800` on the local network and serves the web client over **HTTP/WebSocket**. Traffic is **not encrypted** by default. This is intended for a trusted home LAN and for zero-configuration first use.
- Pairing requires the 6-digit PIN shown on the host's own screen. The PIN is valid for 5 minutes, rotates after every successful pairing, and is never persisted or logged.
- Successful pairing returns a 256-bit random bearer token. The host persists only its SHA-256 hash in `%LOCALAPPDATA%\RiftDesk\state.json`. The raw token stays on the client.
- Possession of a token grants **screen view and full remote keyboard/mouse control** (unless the host operator has switched remote input off). There is no separate view-only role in 0.2.2.
- At most 10 tokens are kept; pairing an 11th device evicts the oldest. The host UI can disconnect clients and the operator can regenerate the PIN; a full token revoke UI is planned. To revoke all devices today, disconnect all, close the host, and delete `state.json`.
- Wrong-PIN attempts are rate limited per IP: 5 failures in 60 seconds locks that IP out for 60 seconds. This slows, but does not eliminate, online guessing of a 6-digit PIN on a LAN. The 5-minute PIN rotation and manual "New PIN" limit exposure.
- WebSocket URLs carry the token in the query string. ASP.NET request logging is set to Warning so token-bearing URLs are not written to the host log. Avoid sharing logs or browser history. Native clients may send `Authorization: Bearer` instead.
- Pairing is LAN-oriented. **Do not expose port 47800 directly to the internet.** Use TLS and an authenticated tunnel/reverse proxy (see below).
- **Tailscale integration:** the Windows host can publish itself through the installed Tailscale service using `tailscale serve --bg --https=47843 http://127.0.0.1:47800`. It refuses to reuse a conflicting Serve port and refuses any port with public Funnel enabled; it never invokes `tailscale funnel`. Tailnet access is private network access only - RiftDesk's PIN/token gate still applies. The host removes the Serve rule it created on graceful shutdown.

## Using RiftDesk on untrusted networks

Choose one of these:

1. **Host TLS** - run the host with a PFX certificate and password:
   `RiftDesk.Host.exe --tls-cert C:\certs\riftdesk.pfx --tls-password <password>`. Clients then use `https://host:47800` and `wss://`. A certificate trusted by the client device is required; browsers will warn about self-signed certificates, and service-worker/PWA installation may not work on an untrusted certificate.
2. **Trusted TLS reverse proxy** - put Caddy/nginx in front of the host and proxy both HTTP and WebSocket upgrades. Caddy with a private CA or an internal hostname works well; install the CA on client devices.
3. **Tailscale (or similar WireGuard mesh)** - keep the host bound to the LAN/tailnet, connect devices to the tailnet, and use the host's tailnet address. Optionally use `tailscale serve` for automatic HTTPS. Tailscale ACLs should limit which devices can reach port 47800.
4. **Never** forward port 47800 on your router without TLS and an additional access-control layer.

## Operator controls

The host window is the authority. It can:

- Pause remote keyboard & mouse. This releases every held key/button immediately, ignores further input, and tells clients; viewing continues.
- Share or stop sharing system audio (on by default): turning it off stops WASAPI loopback capture immediately and closes every `/ws/audio` listener; clients are notified on their session socket.
- Toggle on-demand clipboard exchange from the tray menu (**Allow clipboard exchange**) or start with `--no-clipboard`. There is no background clipboard monitoring; text is only read or written when a paired client explicitly requests it.
- Generate a new PIN.
- Manage paired devices: per-device revoke and revoke all immediately disconnect the affected device(s) and delete their token hashes; the device must pair again with a fresh PIN.
- Disconnect all clients. Every held key/button is released and sockets are closed.
- Quit the host (window Quit button or tray → Exit). Shutdown releases all input before exiting. Closing the window hides it to the system tray instead of quitting.

The host window is DPI-aware: from 0.2.1 it scales with Windows display scaling and shrinks proportionally if the full layout would not fit the screen. UI mode writes a small `host.log` in the data directory (or `--log-file`) recording start-up, client connects/disconnects, and screen-capture errors.

The host does not support a view-only client or per-client permissions yet. Anyone with a token has full control while input is enabled.

## Safety of synthetic input

- RiftDesk uses Win32 `SendInput` with scan codes and mouse flags. It does not install a driver, create a virtual gamepad/Xbox controller, or bypass anti-cheat.
- Some games and anti-cheat systems block or ignore synthetic input, especially titles using exclusive raw input or kernel-level anti-cheat. RiftDesk cannot guarantee compatibility with those titles. Use it where remote play is permitted by the game's terms.
- Auto-release is enforced by the host: when a connection closes, aborts, times out, or the operator pauses/disconnects, every key/button owned by that connection is released. Clients also release on blur, hidden tab, page hide, and pointer cancellation. This prevents the most common "stuck key" failure, but a host process that is force-killed cannot send key-up events; Windows releases physical keys on process exit, and a reboot clears all state.
- Modifier keys are ordinary held keys. If a client disconnects while holding Shift, the host releases Shift. Games that latch modifier state in unusual ways may still need a tap of the key.

## Privacy and data handling

- Screen frames are captured from the selected display and sent only to authenticated WebSocket connections. No screen data is stored on disk by the host. (Clipboard text is exchanged on demand and never stored; use the tray menu's **Allow clipboard exchange** toggle or `--no-clipboard` to disable.)
- Client layouts, sensitivity, overlay preferences, and host tokens are stored in browser `localStorage` on the client device. Clearing site data / uninstalling the app removes them.
- The host stores device names and token hashes in `state.json`. PINs and raw tokens are not stored.
- System audio (WASAPI loopback of the default playback device) is captured only while the operator has sharing enabled and at least one paired client holds an open `/ws/audio` connection. PCM chunks are relayed in memory to authenticated listeners; they are never recorded, logged, or written to disk. Audio is receive-only: RiftDesk never opens a microphone.
- Clipboard exchange is on-demand plain text only (`clipboardGet` / `clipboardSet`); nothing is monitored in the background, and `--no-clipboard` disables it. Clipboard text is never logged or stored.
- No file transfer, telemetry, or cloud relay exists. Nothing leaves the LAN except traffic you explicitly route (e.g., via Tailscale or a reverse proxy).

## Known limitations / future work

- Encrypt-by-default with automatic certificates or a relay is not implemented.
- View-only tokens are not implemented (a token grants control while input is enabled).
- No application-level message signing; transport security depends on TLS or the trusted LAN.
- PIN entry is rate-limited per IP only; distributed guessing across many IPs is not mitigated beyond PIN rotation.
- WebSocket token in query string is a pragmatic browser limitation; use TLS to protect it in transit.

## Reporting

This is a 0.2.2 local-first build. If you find a security issue, report it privately to the project maintainer before public disclosure.
