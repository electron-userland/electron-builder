---
"electron-builder": minor
---

feat(migrate-schema): print an advisory when the config builds an `nsis-web` target. Web-installer updates are rejected (`ERR_UPDATER_WEB_INSTALLER_DISABLED`) unless `autoUpdater.disableWebInstaller` is `false`. An install made by an `nsis-web` installer of electron-builder 27 opts in through its `resources/package-type` marker, so the main process sets `autoUpdater.disableWebInstaller = false` for installs made by an older installer or when the app switches from `nsis` to `nsis-web`. The advisory also says when to set `nsisWeb.allowUnverifiedAppPackage`. It is printed for every config format (for a JS/TS config, when `migrate-schema` can read it with the `typescript` package) and never rewrites the config (`disableWebInstaller` is a runtime setting).
