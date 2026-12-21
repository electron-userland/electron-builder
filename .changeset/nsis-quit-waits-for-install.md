---
"electron-updater": patch
---

fix(updater): on Windows, a quit while `quitAndInstall()` checks the downloaded installer waits until the installer has started, so the update is installed
