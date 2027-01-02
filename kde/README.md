# RiftDesk for Fedora KDE Wayland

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
