---
"app-builder-lib": patch
"builder-util-runtime": patch
"electron-updater": patch
---

fix: build and update messages say what happened: the errors and the warning of the `app.asar` size check and `ERR_UPDATER_UPDATE_FILE_NOT_FOUND` end with a link to their migration section, a failed download names the port of its URL, a Windows file that osslsigncode signs on macOS or Linux is logged as signed with osslsigncode instead of signtool.exe, Electron and toolset downloads log their progress in 25% steps in non-TTY output, and electron-updater names the staged rollout when it withholds an update, says that the quit after `quitAndInstall({ waitUntilNextLaunch: true })` installs nothing, names the elevation helper (such as pkexec) it installs with, logs each error without a doubled `Error:` prefix and no empty error lines, and leaves no unhandled rejection when an app ignores the `downloadPromise` of `checkForUpdates()` after a failed download.
