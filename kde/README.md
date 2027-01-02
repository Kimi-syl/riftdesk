# RiftDesk for Fedora KDE Wayland

For the new Rust host and native iPad client, see [RiftDesk Direct](direct/README.md). It supports full-chroma video, a dedicated HiDPI virtual screen and automatic recovery after app switching. The instructions below cover the older KRDP panel and gateway.

Standalone Rust companion to RiftDesk. Requires Plasma Wayland with krdpserver supporting --plasma and --virtual-monitor, systemd user services, kreadconfig6 and systemsettings. Run cargo run in this folder. Licensed under AGPL-3.0-or-later.

1. Configure a remote desktop account in KDE and allow its screen sharing prompts. Use a trusted LAN. Do not forward the port to the internet.
2. Choose the physical pixel dimensions of the iPad and a scale. Apply restarts the KDE remote desktop service with a per-user override, disconnecting clients. The change persists until Restore & stop. Disable automatic startup separately.
3. In Windows App on the iPad add the PC using its LAN address and KDE credentials. Confirm the address in Network Settings if multiple adapters are connected. Use full screen and fit to window. Save the account in the client if desired.

Startup needs a signed-in desktop and access to the KDE wallet. No OS auto-login, relay, 4:4:4, or custom iPad app. KDE keeps its own sharing indicators. The panel never starts RustDesk or its connection manager. No live iPad or unattended test has been performed.

Run cargo test for mode formatting. Use cargo run -- --screenshot panel.png for a rendering check.

The panel uses iproute2 to refresh addresses every three seconds. Auto prefers tailscale0 over private LAN IPs. Choose a different interface if necessary. This changes the address offered for copying, not an existing client session. No ID server is used. Applying the profile requests a two-second restart delay on KDE service failure, subject to systemd rate limits. This cannot reconnect an iPad client automatically.

Enable clipboard redirection in the iPad client. Resend clipboard text replaces the current clipboard with a plain text copy to trigger a fresh change event. Formatting can be lost. Delivery depends on KDE and the client.

## Fedora and iPad setup

Install the host dependencies in a Plasma Wayland session.

```sh
sudo dnf install krdp cargo gcc iproute
cargo build --release --locked
./target/release/rift-panel
```

Choose **2K 4:3** at **200%** for 2048 × 1536 pixels with a 1024 × 768 workspace.
Choose **QHD** at **200%** for 2560 × 1440 with a 1280 × 720 workspace.
Reapply once after upgrading from the old panel. Older overrides used physical
dimensions directly. Fractional scales can round by a pixel. The panel remembers
the last profile written by this version in the systemd override.

Select **Minimize panel after starting** to put the controls away after Apply.
Closing the panel leaves KRDP running. **Start server after Plasma sign-in**
enables repeat access with your KDE account while the desktop and wallet are
available. Test reconnecting locally before relying on it. KDE sharing notices
remain visible. A separate RustDesk installation has its own window settings.

On iPad, connect using Windows App, check pointer alignment at all four corners,
type in a text editor, then disconnect and reconnect with the panel closed.
Use KDE Display Configuration to verify the virtual output while connected.
KRDP controls video encoding. This path cannot request AVC444.

## RiftDesk iPad mode and foreground recovery

The **Fedora KDE** button in the signed iOS app uses an Apache Guacamole
1.6 gateway. Windows App and the official RustDesk client do not get this
recovery behavior. The Rust panel still creates the KWin output through KRDP.
Apply a display profile first. For recent KRDP builds, **Prefer Progressive**
requests the Progressive codec via KRDP_DISABLE_H264. Leave it off if unsupported.
The gateway requests lossless image transfer. This cannot recover color already
lost at capture or prove AVC444 support.

### Private gateway on the Fedora host

Use a current Docker Engine with Compose and Tailscale on both devices.
If you already run Guacamole with a password-based RDP connection, skip the
container setup. The iPad expects HTTPS and WebSocket access under /guacamole/.
Do not publish guacd, RDP or the gateway on the public internet.

1. From the kde/gateway folder, create the local configuration.

   ```sh
   mkdir -m 700 private
   cp user-mapping.example.xml private/user-mapping.xml
   ```

2. Edit the copy. Set a unique gateway password and the separate KDE Remote
   Desktop username and password. XML-escape special characters. Match the KRDP
   port and replace the digest with the SHA-256 fingerprint of the certificate
   selected in KDE Remote Desktop. Obtain the hex digits locally with
   `openssl x509 -in /path/to/krdp.crt -noout -fingerprint -sha256 | cut -d= -f2 | tr -d :`.
   Keep the sha256 prefix. The private file holds plaintext secrets. Keep the
   parent folder at mode 0700. Compose mounts just the file, so the container
   user needs read access to that file. For rootful Docker with the stock
   image, grant access with `setfacl -m u:1001:r private/user-mapping.xml`
   if necessary. Recreate the container after replacing the file. Never commit it. Use a dedicated Guacamole account with access to
   only this desktop.
3. Run `docker compose up -d`. The gateway listens on loopback port 18080.
   Allow the guacd container to reach KRDP on the Docker host gateway.
   Set up a private HTTPS route with `tailscale serve --bg http://127.0.0.1:18080`
   on a host with no conflicting Serve route. Restrict access to your devices
   in Tailscale. Keep access logs free of query strings as they include tokens.
4. Check the HTTPS /guacamole/ page on your iPad. Sign in as ipad, verify that
   KDE opens, then disconnect. For trouble, inspect `docker compose logs`
   locally and check certificate, graphics support and KDE wallet availability.
5. Install the signed iOS build. In **Fedora KDE**, enter the Serve hostname
   without scheme or path, username **ipad**, connection ID **KDE** and the
   gateway password. For database-backed gateways use the connection's numeric
   ID. Saving the password in Keychain is optional. Leave the password blank
   to reuse it. Forget login removes the saved password for this host and user.

### Check app switching

Switch away for 10 seconds and five minutes. On return a live tunnel should
respond to a ping without opening a new desktop. An unresponsive tunnel gets
1.8 seconds to answer before replacement. A closed tunnel retries immediately.
Further failures wait 1, 2, 4, 8 and then 10 seconds. Disconnect cancels attempts.
Verify this by switching apps again. A rejected login returns to the form.
Test typing and pointer alignment after rotating the tablet. If iPadOS kills
the app, reopen Fedora KDE and tap Connect. The previous profile is prefilled.
A fresh RDP connection can recreate the virtual monitor and move windows.
The app cannot keep iPadOS from suspending networking.
