---
"electron-updater": patch
---

fix(updater): on macOS, make `quitAndInstall()` wait for Squirrel.Mac to stage the latest download. Before, once one update had been staged, a later update check that downloaded again (the same version included) left `quitAndInstall()` quitting at once, so the app could relaunch on the old version. After, it quits when the latest download has been staged.
