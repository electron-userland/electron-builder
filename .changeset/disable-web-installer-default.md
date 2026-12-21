---
"electron-updater": major
---

feat(updater): default `disableWebInstaller` to `true`

BREAKING CHANGE: `AppUpdater.disableWebInstaller` defaults to `true` (electron-updater 6: `false`): a web-installer update is rejected with `ERR_UPDATER_WEB_INSTALLER_DISABLED` unless `disableWebInstaller` is `false`. Installs made by an `nsis-web` installer built with electron-builder 27 opt in through the `resources/package-type` marker. For other installs that update through an NSIS web installer, set `autoUpdater.disableWebInstaller = false` in the main process. See https://www.electron.build/docs/migration/v27-runtime-changes#disablewebinstaller-defaults-to-true
