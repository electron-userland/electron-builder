---
"electron-updater": patch
---

fix(updater): an NSIS update with `isAdminRightsRequired` checks whether `elevate.exe` may run before the downloaded update is hashed again
