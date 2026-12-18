import type { CapacitorConfig } from '@capacitor/cli';

/**
 * RiftDesk native shell configuration.
 *
 * The shell only bundles the built web client (`../client/dist`); the Windows
 * host is never embedded. RiftDesk hosts are LAN-first and default to plain
 * HTTP/WS on port 47800, so the WebView is explicitly allowed to talk to
 * cleartext LAN origins (see docs/MOBILE.md for the security trade-off):
 *
 *  - Android: `androidScheme: 'http'` serves the bundled app from
 *    http://localhost, so fetch/WebSocket calls to http://<lan-ip>:47800 are
 *    not mixed content. `cleartext: true` plus
 *    `android:usesCleartextTraffic="true"` in AndroidManifest.xml permits the
 *    cleartext traffic itself.
 *  - iOS: `iosScheme` stays `capacitor` (capacitor://localhost); Info.plist
 *    carries NSAppTransportSecurity exceptions so http://<lan-ip>:47800 and
 *    ws://<lan-ip>:47800 are allowed from WKWebView.
 */
const config: CapacitorConfig = {
  appId: 'com.riftdesk.app',
  appName: 'RiftDesk',
  webDir: '../client/dist',
  // Matches the client's theme/background color (#05070d) for a seamless dark shell.
  backgroundColor: '#05070d',
  server: {
    // Served from http://localhost on Android (matches the LAN HTTP hosts).
    androidScheme: 'http',
    // Allow cleartext HTTP/WS to LAN hosts; also patched into AndroidManifest.xml.
    cleartext: true,
  },
  android: {
    // Keep mixed content blocked; the app itself is http://localhost so it is not needed.
    allowMixedContent: false,
    backgroundColor: '#05070d',
  },
  ios: {
    contentInset: 'never',
    backgroundColor: '#05070d',
  },
};

export default config;
