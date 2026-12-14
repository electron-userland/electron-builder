---
"electron-updater": minor
---

feat(mac): tell before the download when the current user cannot replace the app bundle

When the current user cannot write to the app bundle or its folder (an app installed by an MDM tool or an administrator, from a `pkg`, or any app in `/Applications` for a standard user), Squirrel.Mac asks for an administrator's name and password once the update is downloaded; a user who has none can only cancel, and the `error` does not say why.

- `MacUpdater.installAccess()` reports `writable`, `administrator-required` or `read-only-volume` for the running app, without downloading or changing anything, so a managed build can hide its update UI. The `SquirrelMacEnableDirectContentsWrite` user default is honoured from Electron 44 on, as in Squirrel.Mac; an ACL that denies `delete_child` is not detected.
- `MacUpdater.allowAdministratorPrompt = false` (defaults to `true`, the behavior so far) makes `downloadUpdate` reject with `ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR` before anything is downloaded or handed to Squirrel.Mac, so the prompt is never shown. With the default, a warning is logged before the download.
- An app on a read-only volume (started from its disk image, or translocated by macOS) no longer downloads an update that Squirrel.Mac refuses to install: `downloadUpdate` rejects with `ERR_UPDATER_MAC_READ_ONLY_VOLUME` before the download. With `autoInstallEvent: "manual"` it resolved before and now rejects.
- `autoUpdater instanceof MacUpdater` (and `NsisUpdater`, `AppUpdater`, ...) is true again for the exported `autoUpdater`, as in electron-updater 6; it is how an app reaches `installAccess()` and `allowAdministratorPrompt`.

See https://www.electron.build/docs/features/auto-update#macos-install-access
