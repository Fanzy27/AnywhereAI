# AnywhereAI Mobile (Capacitor)

The mobile app is a **client** for a personal AnywhereAI server: it connects with a one-time connection code
(or URL + token), then reads sessions/documents and chats with agents. It does **not** run local agents, does not
start the all-in-one server, and cannot read files on a computer.

## What works (Android & iOS, v0.1.0)

- First-run onboarding on a phone: **server only** — connection code (paste or scan) + device name. No model API,
  local agents, data locations or document initialization (the server/desktop owns those). Phone chat is full-width, bubble-style,
  with a compact session header and always-visible row actions on touch devices.
- Connection code exchange (`POST /api/v1/join`) → client token; the server must be reachable over **HTTPS**
  (Android rejects self-signed and cleartext endpoints).
- Home / Inbox / Chat / Calendar / Documents / Sources / Settings over the live hub.
- Native QR scanning via `@capacitor-mlkit/barcode-scanner` (camera permission included; falls back to paste if
  the device has no scanner support).
- Local notifications permission and scheduling, status bar, Android back button (closes dialogs first).

## Build

Prerequisites: Node 24, JDK **21** (Capacitor 7 compiles with source 21), Android SDK Platform 35 + Build-Tools 35.0.0.
Set `JAVA_HOME`, `ANDROID_HOME`, and create `android/local.properties` with `sdk.dir=<your-sdk>`.

```bash
# from platform/
cd web && npm run build
cd ../mobile && npx cap sync android
cd android && ./gradlew assembleRelease          # unsigned release APK
# sign with the personal release key (kept outside the repo):
$ANDROID_HOME/build-tools/35.0.0/zipalign -f -p 4 \
  app/build/outputs/apk/release/app-release-unsigned.apk /tmp/aa.apk
$ANDROID_HOME/build-tools/35.0.0/apksigner sign \
  --ks <keystore> --ks-key-alias anywhereai \
  --out app/build/outputs/apk/release/AnywhereAI-android-signed.apk /tmp/aa.apk
```

Current artifact: `mobile/dist/AnywhereAI-android-0.1.0.apk` (versionCode 1, versionName 0.1.0,
minSdk 23, targetSdk 35, debug/WebView inspection disabled in release).
The personal signing keystore lives outside this repository; future updates must use the same key.

## iOS (Swift Package Manager)

The iOS project uses **Swift Package Manager, not CocoaPods** (since 2026-11-25). Capacitor and the official plugins are
local Swift packages listed in `ios/App/CapApp-SPM/Package.swift`, which `cap sync` regenerates — do not edit it by hand.
No `pod install`, no Podfile, no CocoaPods needed. Prerequisites: Xcode 26.x with the matching iOS platform
(Xcode › Settings › Components, or `xcodebuild -downloadPlatform iOS`).

```bash
# from platform/
cd web && npm run build
cd ../mobile && npx cap sync ios       # copies web/dist and rewrites CapApp-SPM/Package.swift
open ios/App/App.xcodeproj             # or build for a simulator:
xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 16e' -derivedDataPath ios/DerivedData build
```

`@capacitor-mlkit/barcode-scanning` has no Swift package (Google ML Kit ships only through CocoaPods), so on iOS the
connection code is pasted instead of scanned; Android keeps native scanning.

## Notes / gaps

- iOS release archiving & TestFlight upload are automated in `.github/workflows/release.yml` via `mobile/scripts/fetch-ios-profiles.mjs` and `mobile/scripts/prepare-ios-release.mjs`.
- The phone needs a **valid HTTPS** hub URL. An IP with a valid Let's Encrypt certificate (as the current server has)
  works; a plain-IP self-signed certificate does not.
- The mobile app is a client; "add local Agent"/server install remain desktop-only.
