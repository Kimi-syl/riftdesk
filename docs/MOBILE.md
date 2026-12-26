# RiftDesk Mobile (Capacitor shells)

RiftDesk ships as a **web client** plus two thin **native shells** built with [Capacitor](https://capacitorjs.com): an Android app and an iOS app. The shells bundle the exact same `client/dist` build the Windows host serves; they contain no host code. Everything you can do in the browser client works in the shells, with native advantages:

- the app launches fullscreen from the home screen (no browser chrome),
- **cleartext LAN HTTP is allowed** by default on both platforms, so you can connect to `http://<pc-ip>:47800` without a TLS certificate,
- the dark launch background and both orientations are configured,
- assets are local, so the shell opens instantly even before the host is reachable.

```
client/                 Vite/TypeScript web client (owned by client-engineer)
  dist/                 built output - the single source of truth for the shell's web assets
mobile/                 Capacitor project (this folder)
  capacitor.config.ts   appId com.riftdesk.app, appName RiftDesk, webDir ../client/dist
  package.json          scripts: sync, sync:android, sync:ios, android:open, ...
  android/              generated Android Studio / Gradle project (checked in)
  ios/                  generated Xcode project (checked in)
scripts/build.ps1       release build of host + client; mobile shells are built separately (see below)
```

> **The local host release script does not build native shells.** GitHub Actions builds the signed Android release APK when the four Android signing secrets are configured, and builds an unsigned iOS device IPA on a macOS runner. Installing the iOS IPA on a physical device requires Apple signing credentials. The `android/` and `ios/` projects are generated and configured, and the exact commands to build/install them on a machine with the toolchains are documented below.

---

## Prerequisites

| Target | You need | Notes |
| --- | --- | --- |
| Web assets (both) | Node.js 24+, npm | `npm --prefix client install` then `npm --prefix client run build`, or `npm --prefix mobile run build:client`. |
| Android | Current Android Studio with Android SDK **API 37** and build-tools 37.0.0, plus **JDK 21** (Android Studio's bundled JBR 21 works). Set `JAVA_HOME` or use Studio's embedded JDK. | Capacitor 9 targets `compileSdk 37` / `targetSdk 37`, `minSdk 26`, and uses Gradle 9.8.2. `ANDROID_HOME` should point at your SDK (`%LOCALAPPDATA%\Android\Sdk`). |
| iOS | **macOS** with **Xcode 16+**, command-line tools, and CocoaPods (`sudo gem install cocoapods` or `brew install cocoapods`). | Capacitor 9's iOS deployment target is iOS 16+. The project uses the classic UIKit app/scene lifecycle (`AppDelegate` + `SceneDelegate` with `CAPBridgeViewController` as the window root - not a SwiftUI hosting-controller wrapper, which crashed when WebKit added child view controllers). The DOM fullscreen button is hidden in the native apps (the webview is already edge-to-edge full screen). iOS builds cannot be produced on Windows. |
| Device | Android phone with USB debugging enabled, or iPhone/iPad with a development team for signing. | Emulators/simulators work too, but a real device is the realistic target for gaming latency. |

`mobile/node_modules` is installed with `npm --prefix mobile install` (Capacitor 9.2.x CLI, core, android, ios, TypeScript 7).

---

## How the shell works

`mobile/capacitor.config.ts`:

```ts
const config: CapacitorConfig = {
  appId: 'com.riftdesk.app',
  appName: 'RiftDesk',
  webDir: '../client/dist',
  backgroundColor: '#05070d',       // same dark tone as the client theme-color
  server: {
    androidScheme: 'http',   // Android serves the bundled app from http://localhost
    cleartext: true,         // allow HTTP/WS to LAN hosts (also in AndroidManifest.xml)
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#05070d',
  },
  ios: {
    contentInset: 'never',
    backgroundColor: '#05070d',
  },
};
```

- **`webDir: '../client/dist'`** - `npx cap sync` copies `client/dist` into the native projects' web asset folders (`android/app/src/main/assets/public`, `ios/App/App/public`). Never edit those copies; edit `client/` and sync.
- **Android cleartext** - Capacitor's WebView loads the app from `http://localhost` (`androidScheme: 'http'`), so requests to `http://<pc-ip>:47800` and `ws://<pc-ip>:47800` are **not** mixed content. The checked-in `android/app/src/main/AndroidManifest.xml` has `android:usesCleartextTraffic="true"` on `<application>`, and Capacitor 9's `cleartext: true` sync also generates `res/xml/network_security_config.xml` and references it from the manifest. Without those settings, Android 9+ blocks all plain HTTP.
- **iOS ATS** - the app is served from `capacitor://localhost` (Capacitor's default `iosScheme`). `ios/App/App/Info.plist` carries an `NSAppTransportSecurity` dictionary that allows arbitrary loads / local networking so `http://` and `ws://` to LAN IPs work from WKWebView. See [Cleartext & ATS](#cleartext--ats-security-trade-off) below.
- **Dark background & orientations** - `#05070d` (the client's `theme-color`) is used for the WebView, the native window background, the splash screens and the launch screen. Android's `AndroidManifest.xml` activity is not orientation-locked (both orientations); iOS `Info.plist` lists portrait + both landscape orientations for iPhone and iPad.
- **Deep links / routing** - none. The client is a single-page app that discovers the host from the address you type; no hostname is baked in.

---

## One-time: generating the native projects

The `android/` and `ios/` projects are **already generated and checked in** (see the folder listing). To regenerate from scratch (e.g. after deleting them, or after upgrading Capacitor):

```powershell
# from the repository root
npm --prefix client install
npm --prefix client run build          # produces client/dist (required: cap add refuses a missing webDir)
npm --prefix mobile install
npm --prefix mobile run android:add    # npx cap add android  -> mobile/android
npm --prefix mobile run ios:add        # npx cap add ios      -> mobile/ios (works on Windows too; the Xcode project is plain text)
```

`npx cap add` must run **inside `mobile/`** so it picks up `capacitor.config.ts`:

```powershell
cd mobile
npx cap add android
npx cap add ios
```

Re-apply the platform tweaks if you regenerate (they are described in [Platform configuration](#platform-configuration) and are already present in the checked-in projects):

### Platform configuration

| Platform | File | What is configured in the checked-in project |
| --- | --- | --- |
| Android | `mobile/android/app/src/main/AndroidManifest.xml` | `android:usesCleartextTraffic="true"`, generated `networkSecurityConfig`, and `android:allowBackup="false"` on `<application>`; `android:screenOrientation` **absent** on the main activity (both orientations); theme `@style/AppTheme` |
| Android | `mobile/android/app/src/main/res/values/styles.xml` + `values/colors.xml` | dark `AppTheme` / `AppTheme.NoActionBar` (`windowBackground`, `statusBarColor`, `navigationBarColor` = `#05070D`) and `AppTheme.NoActionBarLaunch` (`windowSplashScreenBackground` = `#05070D`, `postSplashScreenTheme`) |
| Android | `mobile/android/app/src/main/res/drawable*/splash.png`, `mipmap-*/ic_launcher*.png`, `values/ic_launcher_background.xml` | RiftDesk splash (client icon on `#05070D`) for every portrait/landscape density; launcher icons + adaptive-icon foreground generated from `client/dist/icons/icon-512.png`; adaptive background `#05070D` |
| iOS | `mobile/ios/App/App/Info.plist` | `NSAppTransportSecurity` (`NSAllowsArbitraryLoads`, `NSAllowsLocalNetworking`), `NSLocalNetworkUsageDescription`, `UIUserInterfaceStyle` = `Dark`, `UISupportedInterfaceOrientations` (portrait + both landscape; iPad also upside-down) |
| iOS | `mobile/ios/App/App/Base.lproj/LaunchScreen.storyboard`, `Assets.xcassets/Splash.imageset`, `Assets.xcassets/AppIcon.appiconset` | launch screen background `#05070d`; dark 2732x2732 splash (client icon centered); 1024x1024 app icon from `client/dist/icons/icon-512.png` |

Branded assets (splash + icons) were generated from the client's own icon; if the client icon changes, regenerate them or replace the PNGs by hand - nothing breaks if you leave the defaults, the shell just looks less RiftDesk.

---

## Sync workflow (after any client change)

```powershell
# from the repository root
npm --prefix mobile run sync           # builds client, then `cap sync` (both platforms)
npm --prefix mobile run sync:android   # build client + cap sync android
npm --prefix mobile run sync:ios       # build client + cap sync ios
npm --prefix mobile run sync:only      # `cap sync` without rebuilding the client (client/dist already fresh)
```

`cap sync` = `cap copy` (copies `client/dist` into the native projects) + `cap update` (updates native dependencies/plugins). Run it every time the client changes and before opening/building a native project. The release host build (`scripts/build.ps1`) does **not** sync mobile - it only builds the web client for the host's `wwwroot`.

Quick sanity check after syncing: `android/app/src/main/assets/public/index.html` and `ios/App/App/public/index.html` should exist and match `client/dist/index.html`.

---

## Android: build & install

### Option 1 - Android Studio (recommended first time)

```powershell
npm --prefix mobile run sync:android
npm --prefix mobile run android:open      # npx cap open android -> launches Android Studio
```

In Android Studio: wait for Gradle sync to finish -> pick your device/emulator in the toolbar -> **Run** (Shift+F10). Studio installs the debug APK on the connected device and launches it. `adb devices` should list your phone (enable **Developer options -> USB debugging**; accept the RSA prompt on the phone).

### Option 2 - Gradle from the command line

```powershell
# from the repository root (Windows)
npm --prefix mobile run sync:android

cd mobile\android
.\gradlew.bat assembleDebug                # -> app\build\outputs\apk\debug\app-debug.apk

# install on the connected device
adb install -r app\build\outputs\apk\debug\app-debug.apk
# or let Gradle build + install in one go
.\gradlew.bat installDebug
```

(`mobile` npm scripts wrap the same thing: `npm --prefix mobile run android:build` = `cap sync android && cd android && gradlew.bat assembleDebug`.)

### Release APK / AAB (signed)

Debug APKs are fine for personal use. The checked-in `android/app/build.gradle` signs the `release` build when all four of these environment variables are set:

| Variable | Value |
| --- | --- |
| `ANDROID_KEYSTORE_PATH` | Path to the `.keystore` / `.jks` file |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore (store) password |
| `ANDROID_KEY_ALIAS` | Key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | Key password |

```powershell
cd mobile\android
$env:ANDROID_KEYSTORE_PATH = 'C:\keys\riftdesk-release.keystore'
$env:ANDROID_KEYSTORE_PASSWORD = '<storePassword>'
$env:ANDROID_KEY_ALIAS = 'riftdesk'
$env:ANDROID_KEY_PASSWORD = '<keyPassword>'
.\gradlew.bat assembleRelease          # -> app\build\outputs\apk\release\app-release.apk
.\gradlew.bat bundleRelease            # -> app\build\outputs\bundle\release\app-release.aab (for Play)
```

If the variables are unset, `assembleRelease` produces an unsigned release APK. If only some are set, Gradle fails with an explicit "Incomplete release signing env" error rather than silently emitting an unsigned artifact.

**GitHub Actions:** `.github/workflows/build.yml` runs the signed release build on pushes to `main`, `v*` tags and manual dispatch. Store the keystore as repository secret `ANDROID_KEYSTORE_BASE64` (base64 of the keystore file), plus `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. The workflow decodes the keystore into `$RUNNER_TEMP` and passes the other values as environment variables. Download `RiftDesk-Android-release.apk` from the run's **Artifacts** section; tag builds also attach the host zip, APK and unsigned iOS IPA to the GitHub Release.

> Keep the keystore and its passwords out of the repository. Root `.gitignore` and `mobile/.gitignore` exclude `*.keystore`, `*.jks`, `keystore.properties`, `local.properties` and build outputs; double-check before committing.

### Requirements recap (Android)

- `mobile/android/local.properties` (generated by Studio / `cap open`) points at your SDK: `sdk.dir=C\:\\Users\\<you>\\AppData\\Local\\Android\\Sdk`. It is machine-specific and git-ignored; create it by hand if Gradle cannot find the SDK.
- Gradle needs JDK 21; if `gradlew.bat` fails with "Unsupported class file major version" or "Android Gradle plugin requires Java 21", set `JAVA_HOME` to Android Studio's `jbr` folder.
- First Gradle run downloads the Android Gradle Plugin and dependencies (a few hundred MB); subsequent builds are incremental.

---

## iOS: build & install

iOS builds require **macOS + Xcode**. The `ios/` project is checked in so a Mac user can open it directly.

```bash
# on macOS, from the repository root
npm --prefix client install && npm --prefix client run build
npm --prefix mobile install
npm --prefix mobile run sync:ios
npm --prefix mobile run ios:open          # npx cap open ios -> opens ios/App/App.xcworkspace in Xcode
```

In Xcode: select the **App** scheme and your device (or a simulator) -> set the **Team** under *Signing & Capabilities* (automatic signing, your Apple ID) -> **Run** (Cmd+R). The first run on a physical device also needs the device to trust your developer certificate (Settings -> General -> VPN & Device Management).

Command-line alternative (simulator):

```bash
cd mobile
npx cap sync ios
xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Debug \
    -destination 'generic/platform=iOS Simulator' build
```

Or the npm shortcut: `npm --prefix mobile run ios:build`.

Archive for TestFlight/App Store (needs a paid Apple Developer account): Xcode -> **Product -> Archive** -> Distribute App.

**GitHub Actions iOS artifact:** the workflow's `ios-build` job runs on `macos-latest`, executes `cap sync ios` (which runs `pod install`), builds the `iphoneos` Release app with `CODE_SIGNING_ALLOWED=NO`, and packages `Payload/App.app` as `RiftDesk-iOS-unsigned.ipa`. Download it from the run's **Artifacts** section. It is an unsigned device binary, not a simulator build; it must be signed with an Apple Developer certificate and matching provisioning profile before installation on an iPhone.

> **CocoaPods:** `cap sync ios` runs `pod install` in `ios/App`. If pods are missing, `cd mobile/ios/App && pod install` (or `npx cap sync ios` again after installing CocoaPods). `App.xcworkspace` is checked in; `Podfile.lock` is generated by `pod install` and is not tracked until a macOS build updates it.

---

## Cleartext & ATS (security trade-off)

RiftDesk hosts default to **plain HTTP/WebSocket on port 47800** on the LAN. For the native apps to reach such hosts, both shells deliberately allow cleartext traffic:

**Android** - `mobile/android/app/src/main/AndroidManifest.xml`:

```xml
<application
    android:allowBackup="false"
    android:usesCleartextTraffic="true"
    ... >
```

**iOS** - `mobile/ios/App/App/Info.plist`:

```xml
<key>NSAppTransportSecurity</key>
<dict>
    <key>NSAllowsArbitraryLoads</key><true/>
    <key>NSAllowsLocalNetworking</key><true/>
</dict>
```

What this means and how to tighten it:

- The permission applies to the whole WebView, so the app can talk to any `http://`/`ws://` LAN host, not just RiftDesk. It does **not** make the traffic private - anyone on the same Wi-Fi can still sniff it. On untrusted networks use TLS (host `--tls-cert`, or Tailscale Serve - see [docs/DEPLOY.md](DEPLOY.md)); the shell connects to `https://` / `wss://` hosts exactly the same way.
- To tighten Android to only your host, replace `usesCleartextTraffic` with a `networkSecurityConfig` XML that lists `cleartextTrafficPermitted="true"` only for your PC's IP/domain; on iOS, replace `NSAllowsArbitraryLoads` with `NSExceptionDomains` entries for your host. Not required for personal LAN use.
- Cleartext **HTTP** to the LAN is not a secure context in the WebView, so PWA-only browser features (service worker install prompts, some pointer-lock nuances) behave as in a mobile browser over `http://<lan-ip>`. The shell itself is already a native app, so this rarely matters; if it does, use TLS.
- The Android WebView and iOS WKWebView still enforce **CORS** for cross-origin `fetch`/WebSocket. RiftDesk's host API sends permissive CORS headers; if you connect to a host behind a strict reverse proxy, ensure `Access-Control-Allow-Origin` allows the app origin (`http://localhost` on Android, `capacitor://localhost` on iOS).

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `npx cap sync` says the web directory is missing | Build the client first: `npm --prefix client run build` (must produce `client/dist/index.html`). `npm --prefix mobile run sync` does this for you. |
| Android app shows a blank white screen or "ERR_CLEARTEXT_NOT_PERMITTED" | `android:usesCleartextTraffic="true"` is missing from `AndroidManifest.xml` (regenerated?) or you changed `androidScheme` away from `http`. Re-apply the manifest tweak and rebuild. |
| Android can't reach the host, browser on the same phone can | Check the PC firewall allows TCP 47800 on the **Private** profile, and that the phone is on the same LAN/tailnet. Also confirm the address has `http://` and `:47800`. |
| iOS app shows "The resource could not be loaded" / ATS error | `NSAppTransportSecurity` in `Info.plist` is missing the allow-arbitrary-loads / local-networking keys. Re-apply and rebuild. On a physical device, accept the **Local Network** permission prompt (Settings -> RiftDesk -> Local Network). |
| `gradlew.bat` fails with Java version errors | Install JDK 21 (Android Studio -> Settings -> Build Tools -> Gradle -> Gradle JDK = Embedded JDK 21), set `JAVA_HOME`. |
| Gradle: "SDK location not found" | Create `mobile/android/local.properties` with `sdk.dir=...` pointing to your Android SDK, or open the project once in Android Studio. |
| Xcode: "Signing for App requires a development team" | Select your Team in *Signing & Capabilities*. |
| `pod install` fails / out of date | `cd mobile/ios/App && pod repo update && pod install`, then rebuild. |
| Pointer lock / fullscreen / keyboard capture does nothing in the shell | Some WKWebView versions restrict pointer lock; the client falls back to the **Look pad** (drag to turn). Keyboard capture works with a hardware keyboard (iPad) or via the on-screen overlay. |
| Keyboard doesn't appear when typing into the host address | Tap the address field - the native keyboard shows; after connecting, the overlay/on-screen keys are used for the PC. |
| App works on emulator but not on device | Emulator NAT (`10.0.2.x`) differs; use the PC's real LAN IP. Ensure the PC firewall allows the device subnet. |

---

## Limitations of the native shells

- **iOS CI output is unsigned, and Android CI requires signing secrets.** The macOS job compiles and packages an unsigned iOS IPA; installing it on a device requires Apple signing. The signed Android job runs on GitHub Actions when its four secrets are present.
- No push notifications, background streaming, or Android foreground service - the shell is a foreground WebView; if the OS suspends the app, the stream stops.
- No native plugins beyond Capacitor core: no gamepad API integration, no audio, no clipboard/file transfer (same as the web client).
- iOS and Android WebViews do not implement every desktop API identically; pointer lock, keyboard capture, and gamepad support vary by OS version. The on-screen overlay and Look pad work everywhere.
- The shell stores the paired-device token in the WebView's `localStorage`, like the browser client. Uninstalling the app clears it; the host-side token remains until you disconnect all / delete `state.json` (see [docs/DEPLOY.md](DEPLOY.md#pairing--token-operations)).
- Both orientations are enabled; the client shows a "rotate to landscape" hint in portrait, but portrait is usable.

---

## Related docs

- [README.md](../README.md) - overview, quick start, controls, limitations.
- [docs/DEPLOY.md](DEPLOY.md) - LAN deployment, firewall, TLS/Tailscale, pairing/token operations.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) - how the host, protocol, and client fit together.
- [docs/SECURITY.md](SECURITY.md) - threat model and hardening.
