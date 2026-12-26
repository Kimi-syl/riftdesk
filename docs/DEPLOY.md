# RiftDesk Deployment Guide

How to get RiftDesk running on your gaming PC, reach it from a phone or second PC, and - when the network is not fully trusted - put TLS in front of it.

> **Read this first:** RiftDesk is LAN-first. By default the host serves plain **HTTP/WebSocket on port 47800**, unencrypted. Anyone who can reach that port and pair (or steal a token) gets full keyboard/mouse control of the PC. **Never forward port 47800 on your router or expose it to the internet.** For anything beyond a trusted home network, use [host TLS](#option-a---host-tls-pfx) or [Tailscale](#option-c---tailscale-recommended-for-remote-play), and read [docs/SECURITY.md](SECURITY.md).

---

## Contents

- [What you need](#what-you-need)
- [Deploy on the LAN (default)](#deploy-on-the-lan-default)
- [Windows firewall](#windows-firewall)
- [Running the host](#running-the-host)
- [HTTPS / TLS options](#https--tls-options)
  - [Option A - host TLS (PFX)](#option-a---host-tls-pfx)
  - [Option B - TLS reverse proxy (Caddy / nginx)](#option-b---tls-reverse-proxy-caddy--nginx)
  - [Option C - Tailscale](#option-c---tailscale-recommended-for-remote-play)
- [Pairing & token operations](#pairing--token-operations)
- [Updating, uninstalling, data locations](#updating-uninstalling-data-locations)
- [Troubleshooting](#troubleshooting)
- [LAN vs internet: the warning](#lan-vs-internet-the-warning)

---

## What you need

| Role | Requirements |
| --- | --- |
| Gaming PC (host) | Windows 10/11 x64. Nothing else for the release build - `RiftDesk.Host.exe` is a self-contained single-file exe (no .NET install needed). |
| Phone / tablet / second PC (client) | A current browser: Chrome, Edge, Safari 16+, Firefox. Same LAN as the PC (or the same Tailscale tailnet). |
| Native app (optional) | Android device + APK, or iPhone/iPad + IPA. Build steps in [docs/MOBILE.md](MOBILE.md). |
| Building from source | Node.js 24+, .NET 8 SDK, PowerShell 5.1+ (Windows PowerShell or PowerShell 7). |

Release artifacts (produced by `scripts/build.ps1`):

| Artifact | Purpose |
| --- | --- |
| `dist/RiftDesk-Host-win-x64.zip` | Copy this to the PC and extract. |
| `dist/RiftDesk-Host-win-x64/RiftDesk.Host.exe` | The host. |
| `dist/RiftDesk-Host-win-x64/wwwroot/` | Built web client served by the host at `/`. |

---

## Deploy on the LAN (default)

1. **Copy and extract** `RiftDesk-Host-win-x64.zip` to a permanent folder on the PC, e.g. `C:\RiftDesk\`. Keep `wwwroot\` next to `RiftDesk.Host.exe` - that is the web client the host serves.
2. **Run `RiftDesk.Host.exe`** (double-click). No installer, no admin rights needed. If Windows SmartScreen warns about an unsigned exe, choose "More info -> Run anyway".
3. **Allow the firewall prompt** on **Private networks** (see [Windows firewall](#windows-firewall)). Without this, phones on the LAN cannot connect.
4. The host window shows:
   - the **LAN URL(s)** for this PC (e.g. `http://192.168.1.20:47800`), with a Copy button,
   - a big **6-digit PIN** with a countdown (valid 5 minutes, rotates on expiry and after every pairing),
   - a **QR code** for the primary URL,
   - connected devices and the **Allow remote keyboard & mouse** toggle.
5. On the phone (same Wi-Fi/LAN), **scan the QR code** or type the URL in the browser. The client detects the RiftDesk host, asks for the PIN, and connects.
6. If the PC has several network adapters (VPN, Hyper-V, Docker), the host may list several URLs - pick the one in the same subnet as your phone (`ipconfig` on the PC shows the IPv4 addresses).

**Same-PC test:** open `http://localhost:47800` in a browser on the PC itself.

**Finding the PC's IP:**

```powershell
ipconfig | Select-String "IPv4"
# or, more targeted:
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object InterfaceAlias, IPAddress
```

**Sanity check the host is listening:**

```powershell
Invoke-RestMethod http://localhost:47800/api/hello
# -> service=riftdesk, version=0.2.4, hostName=..., pairing=True, pinLength=6
```

---

## Windows firewall

The host listens on **TCP 47800** on all interfaces (`0.0.0.0`) by default. Windows Defender Firewall normally shows a prompt the first time the exe listens: tick **Private networks** and click **Allow access**. If you dismissed that prompt, add the rule explicitly.

Run **as Administrator** (Windows PowerShell or PowerShell 7):

```powershell
# Allow inbound TCP 47800 on Private networks only
New-NetFirewallRule -DisplayName "RiftDesk Host (TCP 47800)" `
    -Direction Inbound -Protocol TCP -LocalPort 47800 -Action Allow -Profile Private

# Verify
Get-NetFirewallRule -DisplayName "RiftDesk Host (TCP 47800)" | Get-NetFirewallPortFilter

# Remove when you no longer need it
Remove-NetFirewallRule -DisplayName "RiftDesk Host (TCP 47800)"
```

Notes:

- If your network is classified **Public** (Windows Settings -> Network & Internet -> Wi-Fi -> network profile), the Private-only rule will not match. Prefer switching the home network to **Private** rather than opening the port on Public networks (coffee-shop Wi-Fi, etc.).
- If you change the port with `--port`, allow that port instead.
- A reverse proxy on the same PC (`tailscale serve`, Caddy, nginx) connects over loopback, so with `--bind 127.0.0.1` the firewall rule is not needed at all - only the proxy's own port (443) must be reachable.
- `New-NetFirewallRule` needs an elevated shell. If you cannot elevate, allow the app through **Windows Security -> Firewall & network protection -> Allow an app through firewall**.

---

## Running the host

### UI mode (default)

```powershell
.\RiftDesk.Host.exe
```

WinForms host window (~520x700, dark): brand header, status card with connected clients and **Disconnect all**, connection card with the primary LAN URL + PIN + countdown + **New PIN** + QR code, **Allow remote keyboard & mouse** toggle (default ON; turning it off releases all held input and notifies clients), **Open web client**, and **Quit**. Closing the window stops the host and releases all input. There is no tray icon and no console window.

### Headless mode (QA / automation)

```powershell
.\RiftDesk.Host.exe --headless --port 47800 --pin 246810 `
    --webroot .\wwwroot --data-dir C:\RiftDesk\data --ready-file C:\RiftDesk\data\ready.json
```

- Keeps running until Ctrl+C / terminated. No window.
- `--ready-file` is written atomically once listening: `{"url":"http://...","pin":"..."}`. QA reads the URL and PIN from it; console output is not required.
- `--pin` is a **fixed dev/QA PIN** that never rotates or expires. Omit it for a secure rotating PIN: with `--ready-file`, read it from that file; without one, the host prints the PIN and each rotated PIN to the console only (PINs are never written to the log file).
- Omit `--webroot` to use the bundled `wwwroot` next to the published exe (or repo client discovery in a source tree); if no client build is found, the host starts anyway and serves a clear "web client missing" message at `/` instead of crashing.

### All CLI flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--headless` | off | Run without UI. |
| `--port <int>` | `47800` | Listen port; `0` = ephemeral (tests). |
| `--bind <ip>` | `0.0.0.0` | Bind address. Use `127.0.0.1` when only a local proxy should reach the host. |
| `--pin <6 digits>` | rotating PIN | Fixed dev/QA PIN; never rotates or expires. |
| `--webroot <dir>` | none / published `wwwroot` | Folder with the built client (`index.html`). |
| `--data-dir <dir>` | `%LOCALAPPDATA%\RiftDesk` | State (`state.json`) and optional logs. |
| `--fps <int>` | `60` | Stream frame rate target (clamped 2-60). Actual fps depends on GDI capture/JPEG encode speed and client acks. |
| `--quality <int>` | `60` | JPEG quality (clamped 20-95). |
| `--display <index>` | `0` (primary) | Captured display. |
| `--no-input` | off | Start with remote keyboard & mouse disabled. |
| `--audio` / `--no-audio` | audio on | Share PC system audio (WASAPI loopback) over `/ws/audio`; `--no-audio` disables capture. |
| `--clipboard` / `--no-clipboard` | clipboard on | Allow on-demand plain-text clipboard exchange over `/ws`; `--no-clipboard` disables it. |
| `--tailscale` / `--no-tailscale` | UI: on when available | Native Tailscale Serve integration (UI auto-detects; headless needs `--tailscale`). |
| `--tailscale-https-port <port>` | `47843` | Tailnet HTTPS port for Tailscale Serve. |
| `--tls-cert <pfx>` | off | PFX certificate -> serve HTTPS + WSS. |
| `--tls-password <pw>` | - | Password for the PFX. |
| `--ready-file <path>` | - | Headless: write `{"url","pin"}` once listening. |
| `--log-file <path>` | - | Optional log file. |

The published exe finds its client in `wwwroot\` next to itself when `--webroot` is omitted. `scripts/run-host.ps1` wraps these flags with repo-relative defaults for source runs (`-Headless`, `-UsePublished`, `-Port`, `-Pin`, `-NoInput`, `-TlsCert`, ...).

### Background / auto-start (optional, manual)

There is no Windows service, but the standard WinForms host already works as a background app: closing its window hides it to the **system tray** and the host keeps serving. Right-click the tray icon to **Start with Windows** (HKCU Run value) or exit; `scripts\install.ps1 -StartWithWindows` does the same during install. If you specifically want a host with no window at all, create a **Task Scheduler** task that runs `RiftDesk.Host.exe --headless --port 47800 --webroot C:\RiftDesk\wwwroot --data-dir C:\RiftDesk\data --ready-file C:\RiftDesk\data\ready.json` at logon (in your user session). Note that headless mode has no UI to show or rotate the PIN - set a fixed `--pin` only for a trusted LAN, or read the rotating PIN from the ready file (or the console when no ready file is used). The WinForms UI is the recommended way to run RiftDesk on a PC you actually use.

---

## HTTPS / TLS options

Three supported ways to protect traffic. Pick one; **do not** expose plain HTTP to the internet.

| Option | Best for | Client address to enter |
| --- | --- | --- |
| A. Host TLS (PFX) | Trusted LAN / you can install a CA on your devices | `https://<pc-ip>:47800` |
| B. TLS reverse proxy (Caddy/nginx) | You already run a homelab proxy or have a real DNS name + cert | `https://<proxy-host>:443` |
| C. Tailscale (Serve) | Remote play away from home, zero cert management | `https://<machine>.<tailnet>.ts.net:443` or `http://100.x.y.z:47800` |

The client accepts `http://` and `https://` host addresses and derives the matching WebSocket scheme (`ws://` / `wss://`). Explicit schemes and ports are preserved; **a missing port becomes the RiftDesk default 47800**. That matters behind a proxy on port 443: type the port explicitly, e.g. `https://riftdesk.example.com:443`, otherwise the client will try `:47800` and fail to connect.

### Option A - host TLS (PFX)

The host can terminate TLS itself: `--tls-cert <pfx> [--tls-password <pw>]`. It then serves `https://...:47800` and `wss://...:47800` with the same pairing API and web client.

**1. Create a PFX.** For a home LAN, a self-signed certificate with the PC's LAN IP and a DNS name in the SAN is enough:

```powershell
# Run in Windows PowerShell 5.1 (powershell.exe), not PowerShell 7 - New-SelfSignedCertificate lives in the PKI module.
New-Item -ItemType Directory -Force C:\certs | Out-Null

$cert = New-SelfSignedCertificate -Type Custom `
    -Subject "CN=RiftDesk Host" `
    -TextExtension @("2.5.29.17={text}DNS=riftdesk.local&IPAddress=192.168.1.20") `
    -KeyUsage DigitalSignature, KeyEncipherment `
    -FriendlyName "RiftDesk Host" `
    -CertStoreLocation "Cert:\CurrentUser\My" `
    -NotAfter (Get-Date).AddYears(2)

$pw = Read-Host -AsSecureString "Choose a PFX password"
Export-PfxCertificate -Cert $cert -FilePath C:\certs\riftdesk.pfx -Password $pw
```

Replace `192.168.1.20` with the PC's LAN IP (or the Tailscale IP) and `riftdesk.local` with the name you will type. `openssl` works too if you prefer (`openssl req -x509 -newkey rsa:2048 -nodes ...` then `openssl pkcs12 -export -out riftdesk.pfx ...`).

**2. Run the host with the certificate:**

```powershell
.\RiftDesk.Host.exe --tls-cert C:\certs\riftdesk.pfx --tls-password <password>
# or with the helper script:
.\scripts\run-host.ps1 -TlsCert C:\certs\riftdesk.pfx -TlsPassword <password>
```

**3. Trust the certificate on client devices** (needed for a clean padlock, PWA installation, and service worker):

- **Windows PC browser:** import the cert into *Trusted Root Certification Authorities* (`certlm.msc` / `certmgr.msc`), or double-click the exported `.cer` -> Install Certificate -> Local Machine -> Trusted Root.
- **Android:** copy the CA certificate (`.crt`/`.cer`) to the phone -> Settings -> Security -> Encryption & credentials -> Install a certificate -> CA certificate. (The certificate must have `CA:TRUE` / be a CA cert for Android to accept it as a trust anchor; for a simple self-signed leaf, Chrome on Android will still warn.)
- **iOS:** AirDrop/email the certificate -> install the profile -> Settings -> General -> About -> Certificate Trust Settings -> enable full trust for it.

Until the certificate is trusted, browsers show a warning you must accept, and **service workers / PWA installation do not work** on an untrusted certificate. Without a trusted cert, the session still works after clicking through the warning.

> **Security note:** a self-signed certificate is only as trustworthy as the device you install it on. For anything beyond a home LAN, prefer Tailscale Serve or a reverse proxy with a real (Let's Encrypt) certificate. A self-signed cert does not by itself prove the host is the host - it encrypts traffic and stops casual snooping on Wi-Fi.

**4. Connect** with `https://192.168.1.20:47800` (the exact IP/DNS name in the certificate). A mismatch produces a browser warning.

### Option B - TLS reverse proxy (Caddy / nginx)

Terminate TLS on a proxy and forward HTTP + WebSocket upgrades to the host. Bind the host to loopback so only the proxy can reach it:

```powershell
.\RiftDesk.Host.exe --bind 127.0.0.1 --port 47800
```

**Caddy** (automatic HTTPS with a real domain, WebSocket proxying built in):

```caddyfile
riftdesk.example.com {
    reverse_proxy 127.0.0.1:47800
}
```

**nginx** (TLS certificate paths are examples; WebSocket upgrade headers are required):

```nginx
server {
    listen 443 ssl;
    server_name riftdesk.example.com;

    ssl_certificate     C:/certs/fullchain.pem;
    ssl_certificate_key C:/certs/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:47800;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }
}
```

- Clients enter `https://riftdesk.example.com:443` - **include `:443`**, because the client fills in port 47800 when no port is typed. The proxy forwards `/`, `/api/*`, and `/ws` unchanged - RiftDesk uses relative URLs when served same-origin, so it works behind any hostname.
- The proxy does not need to understand RiftDesk; it just needs WebSocket upgrade support and long read timeouts (an idle WebSocket with 4 s pings is fine, but proxies that close idle connections at 30-60 s need the longer timeout).
- **Caveat:** from the host's point of view every client comes from the proxy's IP, so the per-IP pairing rate limit applies to the proxy as a whole. That is acceptable for a small trusted group; it also means a distributed attack through the proxy is not slowed per device.
- Put authentication / network access control in front (VPN, Tailscale, IP allowlist, forward-auth) - RiftDesk's only application-layer gate is the 6-digit PIN and the bearer token.

### Option C - Tailscale (recommended for remote play)

[Tailscale](https://tailscale.com) is a WireGuard mesh VPN. Install it on the gaming PC and on the phone; both sign in to the same tailnet. Traffic is encrypted and only tailnet devices can reach the host - no router port forwarding, no certificates to manage.

RiftDesk's Windows UI mode integrates with the installed Tailscale automatically. When Tailscale is connected and MagicDNS/HTTPS Certificates are enabled, the host runs `tailscale serve --bg --https=47843 http://127.0.0.1:47800` (refusing conflicts or Funnel), displays the resulting `https://<machine>.<tailnet>.ts.net:47843` URL and QR code, and removes its Serve rule on graceful exit. Use **Retry Tailscale** after changing Tailscale state. Port 47843 is deliberately different from TailRemote's 7443 so both hosts can coexist. Headless mode uses `--tailscale` explicitly; `--tailscale-https-port` changes the port and `--no-tailscale` disables the UI integration.

**1. Plain tailnet address (simplest):**

```powershell
# On the PC
tailscale ip -4                  # e.g. 100.101.102.103
.\RiftDesk.Host.exe              # binds 0.0.0.0, reachable on LAN and tailnet
```

On the phone (with Tailscale connected), open `http://100.101.102.103:47800` and pair. The traffic is inside WireGuard, so plain HTTP on the tailnet is encrypted in transit. (The browser shows a "not secure" HTTP indicator because the URL is http - that is expected; PWA install/service worker still need a secure context, see below.)

**2. Manual Tailscale Serve (HTTPS with a real certificate on your tailnet):**

```powershell
# On the PC: proxy https://<machine>.<tailnet>.ts.net -> http://127.0.0.1:47800
tailscale serve --bg 47800

# Check what is being served
tailscale serve status
```

Run the host bound to loopback so only Tailscale Serve can reach it:

```powershell
.\RiftDesk.Host.exe --bind 127.0.0.1
```

On the phone (Tailscale connected), open `https://<machine>.<tailnet>.ts.net` in the browser - a trusted HTTPS URL, so PWA installation, fullscreen, pointer lock, and the service worker all work. When pairing through the client's host field, enter the address with the port spelled out: `https://<machine>.<tailnet>.ts.net:443` (the client defaults a missing port to 47800; Tailscale Serve listens on 443). Turn it off with `tailscale serve reset`.

**3. Do not use `tailscale funnel` for RiftDesk.** Funnel exposes the host to the **public internet**. RiftDesk's only application gate is the PIN + bearer token; exposing it publicly is not a supported configuration. If you truly need internet access, use Funnel only behind an additional authentication proxy you control - and accept that RiftDesk's LAN-oriented rate limiting was not designed for the public internet.

RiftDesk's automatic Serve integration explicitly refuses a port with Funnel enabled and never invokes `tailscale funnel`. The direct tailnet URL (`http://100.x.y.z:47800`) bypasses the local Serve proxy for lower overhead on clients that do not need PWA HTTPS features; the HTTPS Serve URL is preferred for phones so service worker, fullscreen, and pointer lock work in a secure context.

**Tailscale ACLs:** if you use ACLs, restrict who can reach the PC on TCP 47800 (or 443 for Serve). Example intent: only your own devices can reach `tag:riftdesk-host:47800`. Tailscale's default "allow all in tailnet" is fine for a personal tailnet.

---

## Pairing & token operations

| Task | How |
| --- | --- |
| Pair a device | Enter the 6-digit PIN shown on the host (valid 5 min, rotates after success). |
| Get a fresh PIN | Host UI -> **New PIN**. (Headless with fixed `--pin`: it never rotates - dev/QA only.) |
| See connected devices | Host UI status card (name, short address, connected duration). |
| Kick everyone immediately | Host UI -> **Disconnect all**. Every held key/button is released and sockets close. |
| Pause remote input (keep viewing) | Host UI -> **Allow remote keyboard & mouse** off. Held input is released and clients are told; viewing continues. |
| Forget a device (client side) | Client -> **Forget this device** (clears the stored token for that host). |
| Revoke one device | Host UI -> **Paired (N)** -> select the device -> **Revoke selected** (or tray -> **Paired devices…**). It is disconnected immediately and must pair again with a new PIN. |
| Revoke **all** devices | Host UI -> **Paired (N)** -> **Revoke all** (disconnects everyone and clears stored tokens). Deleting `%LOCALAPPDATA%\RiftDesk\state.json` after quitting the host still works too. |
| Run in the background | Close the host window (it hides to the system tray and keeps serving); double-click the tray icon to reopen, or use the tray menu (Copy link, New PIN, Disconnect all, Paired devices, Start with Windows, Exit). |
| Check tokens on disk | `state.json` contains device names and **SHA-256 hashes** only - never raw tokens or PINs. |

Operational tips:

- A token is a password: anyone holding it gets screen view + full input (while input is enabled). Do not paste tokens into chats, tickets, or logs.
- WebSocket URLs carry the token in the query string; the host logs at Warning level so token-bearing URLs are not written to logs. Browser history and proxies may still see them - use HTTPS when that matters.
- At most 10 tokens are kept; the 11th pairing evicts the oldest. If an old device suddenly asks for the PIN again, that is why.
- PIN entry is rate limited per IP (5 failures in 60 s -> 60 s lockout). A 6-digit PIN is not strong against a determined attacker who can reach the host - keep the host off untrusted networks.

---

## Updating, uninstalling, data locations

| Item | Location |
| --- | --- |
| Host program + web client | The extracted folder (`RiftDesk.Host.exe`, `wwwroot\`, `README.md`) |
| Paired-device state | `%LOCALAPPDATA%\RiftDesk\state.json` by default, or `<data-dir>\state.json` when `--data-dir` is used |
| Logs | Only if `--log-file` is passed |
| Client tokens, layouts, settings | Browser `localStorage` on each client device (cleared by "Forget this device" / clearing site data / uninstalling the app) |

**Update:** stop the host, replace the extracted folder with the new `RiftDesk-Host-win-x64` contents (keep your own data folder if you used a custom `--data-dir`). Paired devices keep working because tokens live in the data dir, not the app folder - unless the release notes say the state format changed. Restart the host.

**Uninstall:** exit RiftDesk from the tray menu (or Quit), delete the extracted folder, delete `%LOCALAPPDATA%\RiftDesk` (this revokes all tokens), remove the firewall rule, and remove the certificate if you installed one. If you enabled **Start with Windows**, turn it off from the tray menu first (it only adds an `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value named `RiftDesk`). Nothing else is written to the registry, no service is installed, no driver is loaded.

---

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Phone can't open `http://<pc-ip>:47800` (timeout) | Firewall (allow TCP 47800 on Private), wrong IP (PC has multiple adapters / VPN), phone on a different network or guest Wi-Fi with client isolation, or the host is bound to `127.0.0.1`. Test `http://localhost:47800/api/hello` on the PC first. |
| Host UI reports the port is in use | Another RiftDesk host (or app) is using 47800. Quit it, or run with `--port 47801` and use `http://<pc-ip>:47801`. |
| Host starts but the page says the web client is missing | `wwwroot\index.html` is not next to the exe, or `--webroot` points to the wrong folder. Re-extract the full zip / pass `--webroot`. |
| Page loads, but "host unreachable" from the connect screen | Stale address, host stopped, or a TLS/cleartext mismatch (https address against an http host). Check the scheme. |
| Wrong PIN / expired PIN | PINs last 5 minutes and rotate after each successful pairing. Use **New PIN** and retype it. |
| "Too many attempts" (HTTP 429) | Rate limited for 60 s after 5 wrong PINs from your IP. Wait for the countdown. |
| Browser warns about the certificate / "Not secure" | Expected for self-signed host TLS or Tailscale's `http://100.x` address. Install/trust the CA, or use Tailscale Serve for a trusted HTTPS URL. |
| PWA install / fullscreen / pointer lock missing on the phone | The page is not a secure context (`http://<lan-ip>`). Use `https://` via Tailscale Serve, reverse proxy, or host TLS with a trusted cert. |
| Native app can't reach the host over LAN HTTP | Android cleartext / iOS ATS settings are part of the generated projects; if you changed them, restore them (see [docs/MOBILE.md](MOBILE.md)). On the iOS simulator, "Local Network" permission must be allowed. |
| Keys seem stuck | Press **Release all keys** in the client (Settings) or toggle **Allow remote keyboard & mouse** off/on on the host; the host auto-releases on disconnect/pause/timeout. If the host process was force-killed, Windows releases physical keys on process exit. |
| Keys/mouse do nothing in a game | The host may have input paused; the game may block synthetic input (exclusive raw input / anti-cheat) - see limitations in the README. Test with Notepad first. |
| Everything is slow / laggy | Wi-Fi congestion or a high-resolution display: the 60 fps default is a target - GDI capture + JPEG encode (no hardware encoding) can cap real fps below it. Lower `--quality` (e.g. 40-50) first, then `--fps` (e.g. 30). |
| Client shows "Waiting for the host's screen…" or "Screen capture error on the host: …" | From 0.2.1 the host re-checks the display size on every frame and rebuilds its capture resources after display changes or a failed `BitBlt`, so RDP window resizes, rotation and monitor mode switches recover automatically. If the error persists, the desktop of the Windows session the host runs in is unavailable (locked screen, disconnected/minimized RDP session, or a different signed-in console user) - keep that session active and unlocked. Check `%LOCALAPPDATA%\RiftDesk\host.log` (or the `--log-file` path) for `screen capture failed:` / `recovered` lines. An RDP session never captures the physical console of another signed-in user. |
| Host window looks tiny / overlapping on a high-DPI laptop | Fixed in 0.2.1: the window scales with Windows display scaling and shrinks proportionally to fit the screen if needed. Make sure you are running the 0.2.1+ `RiftDesk.Host.exe`. |
| Host log has no PIN/token | By design: PINs and tokens are never logged. UI mode also writes `host.log` in the data dir (start-up, clients connecting/disconnecting, screen-capture errors) to help diagnose connection issues. |

---

## LAN vs internet: the warning

RiftDesk 0.2.4 is designed for a **trusted local network** or a **private overlay network (Tailscale/WireGuard)**.

- **Do not** create a router port-forward for 47800.
- **Do not** use `tailscale funnel` or any public tunnel to expose the host unless you add your own authentication layer in front and understand the risk.
- **Do not** run the host on public Wi-Fi (coffee shop, hotel, conference) without TLS + network isolation.
- On a shared/roommate LAN, remember that anyone who can reach port 47800 can attempt to pair; the PIN + rate limit are the only barrier. Pause input or quit the host when you are not using it, and revoke devices from **Paired (N)** (or delete `state.json`) if you suspect a device is compromised.
- A paired device can do anything you could do at the keyboard: open files, run programs, change settings. Watch the host's connected-client list; **Disconnect all** is one click.

For the full threat model see [docs/SECURITY.md](SECURITY.md). For native app builds see [docs/MOBILE.md](MOBILE.md).
