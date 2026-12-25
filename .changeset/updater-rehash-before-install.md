---
"electron-updater": major
---

fix(updater): hash the downloaded update again right before it is installed, and verify an NSIS installer's signature again before `quitAndInstall()`, `installAsync()` or the install on launch starts it and before an installer cached by an earlier launch is reused, and refuse to download an update file whose update info has no checksum (`ERR_UPDATER_NO_CHECKSUM`) with every provider, including GitLab, private GitHub and custom ones

See https://www.electron.build/docs/migration/v27-runtime-changes#downloaded-updates-are-checked-again-before-they-are-installed
