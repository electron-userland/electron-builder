---
"electron-updater": minor
---

feat(updater): `NsisUpdater.installAccess()` tells whether the current user can write to the install folder of the app, and so whether the installer of an update needs elevation (a User Account Control prompt, which asks a standard user for an administrator's name and password). With `allowAdministratorPrompt = false`, `downloadUpdate` rejects with `ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR` before it downloads anything for such an install, and an update that was downloaded before is not installed (`quitAndInstall()`, the install on quit, the install at launch and `installPendingUpdateIfAvailable()` emit `error` with that code instead of starting the installer), for apps that an MDM tool or an administrator installs per machine and updates. The default (`true`) changes nothing. See https://www.electron.build/docs/features/auto-update#windows-install-access
