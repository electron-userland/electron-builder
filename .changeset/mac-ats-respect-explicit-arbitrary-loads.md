---
"app-builder-lib": patch
---

fix(mac): keep an explicit `NSAllowsArbitraryLoads` from `mac.extendInfo`: on non-MAS builds, electron-builder sets `NSAppTransportSecurity.NSAllowsArbitraryLoads` to `true` only when the app has not set it, and adds the local-networking and `localhost`/`127.0.0.1` exceptions that electron-updater's proxy needs.
