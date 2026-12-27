---
"electron-updater": patch
---

fix(updater): on Windows, a quit while `quitAndInstall()` checks the downloaded installer waits until the installer has started, at most 60 seconds, so the update is installed; when the wait times out, an `error` with the code `ERR_UPDATER_INSTALL_QUIT_WAIT_TIMEOUT` is emitted and the quit proceeds
