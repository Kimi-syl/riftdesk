# Rift Panel for Plasma Wayland

Standalone Rust companion to RiftDesk. Requires Plasma Wayland with krdpserver supporting --plasma and --virtual-monitor, systemd user services, kreadconfig6 and systemsettings. Run cargo run in this folder. Licensed under AGPL-3.0-or-later.

1. Configure a remote desktop account in KDE and allow its screen sharing prompts. Use a trusted LAN. Do not forward the port to the internet.
2. Choose the physical pixel dimensions of the iPad and a scale. Apply restarts the KDE remote desktop service with a per-user override, disconnecting clients. The change persists until Restore & stop. Disable automatic startup separately.
3. In Windows App on the iPad add the PC using its LAN address and KDE credentials. Confirm the address in Network Settings if multiple adapters are connected. Use full screen and fit to window. Save the account in the client if desired.

Startup needs a signed-in desktop and access to the KDE wallet. No OS auto-login, relay, 4:4:4, or custom iPad app. KDE keeps its own sharing indicators. The optional RustDesk launcher uses the existing installation separately. No live iPad or unattended test has been performed.

Run cargo test for mode formatting. Use cargo run -- --screenshot panel.png for a rendering check.

The panel uses iproute2 to refresh addresses every three seconds. Auto prefers tailscale0 over private LAN IPs. Choose a different interface if necessary. This changes the address offered for copying, not an existing client session. No ID server is used. Applying the profile requests a two-second restart delay on KDE service failure, subject to systemd rate limits. This cannot reconnect an iPad client automatically.

Enable clipboard redirection in the iPad client. Resend clipboard text replaces the current clipboard with a plain text copy to trigger a fresh change event. Formatting can be lost. Delivery depends on KDE and the client.
