---
"electron-updater": minor
---

feat(updater): `NsisUpdater.installAccess()` tells whether the current user can write to the install folder of the app, and so whether the installer of an update needs elevation (a User Account Control prompt, which asks a standard user for an administrator's name and password). With `allowAdministratorPrompt = false`, `downloadUpdate` rejects with `ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR` before it downloads anything for such an install, for apps that an MDM tool or an administrator installs per machine and updates. The default (`true`) changes nothing. See https://www.electron.build/docs/features/auto-update#windows-install-access
