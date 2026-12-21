---
"electron-updater": major
---

feat(updater)!: install-on-next-launch mode, OS session-end guard, object-form `quitAndInstall`, and `autoInstallEvent` enum

**BREAKING:** `quitAndInstall` takes a single options object, `quitAndInstall({ isSilent, isForceRunAfter, waitUntilNextLaunch })`, with the same defaults. A call that passes the electron-updater 6 positional booleans (`quitAndInstall(isSilent, isForceRunAfter)`) is mapped to the options object and logs a warning that names the object form, until electron-updater 8. See https://www.electron.build/docs/migration/v27-runtime-changes#quitandinstall-takes-an-options-object

```ts
// Before (electron-updater 6)
autoUpdater.quitAndInstall(true, false)

// After (electron-updater 7)
autoUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: false })
```

**BREAKING:** an `autoInstallEvent: "manual" | "onQuit" | "onNextLaunch"` enum (default `"onQuit"`) replaces the `autoInstallOnAppQuit` boolean, which cannot express the three states. Assigning `autoInstallOnAppQuit` maps `true` to `"onQuit"` and `false` to `"manual"` and logs a warning, until electron-updater 8. See https://www.electron.build/docs/migration/v27-runtime-changes#autoinstallevent-replaces-autoinstallonappquit

```ts
// Before (electron-updater 6)
autoUpdater.autoInstallOnAppQuit = false

// After (electron-updater 7)
autoUpdater.autoInstallEvent = "manual"
```

Installing an update while the app quits spawns a detached installer process; when the quit is caused by the OS session ending (shutdown/reboot/log off on Windows), the OS can kill that installer mid-install and leave the app uninstalled but not re-installed (#7807). Two mitigations, both implemented in `BaseUpdater` so NSIS, AppImage, deb, rpm and pacman targets all inherit them:

- **Session-end guard (always on):** when the OS session is ending, the on-quit install is skipped with a warning and the downloaded update stays cached for the next quit. Detection is best-effort: `powerMonitor` `shutdown` on macOS/Linux, `BrowserWindow` `session-end` on Windows (windowless apps cannot be covered on Windows).
- **`autoInstallEvent: "onNextLaunch"` (opt-in; default is `"onQuit"`):** any app quit persists the downloaded update as pending instead of spawning the installer. On the next launch the updater re-validates the cached installer against freshly fetched update info (checksum, code signature on Windows, and an installable-change version check — newer, or a downgrade when `allowDowngrade` is set — as a loop guard) and installs it silently, restarting the app. A single quit can be deferred via the new `quitAndInstall({ waitUntilNextLaunch: true })` option.

The automatic install at startup is restricted to targets that install without an elevation prompt: **NSIS (per-user installs) and AppImage only**. deb/rpm/pacman always elevate via pkexec/sudo to install — an authentication dialog at app launch is not acceptable — so they keep the pending update and log why; per-machine NSIS installs (UAC) are skipped the same way. For those targets, call the new `installPendingUpdateIfAvailable()` explicitly at a moment the app controls.

`autoInstallEvent: "onNextLaunch"` is opt-in in electron-updater 7 and is planned to become the DEFAULT in electron-updater 8 to resolve this class of session-end corruption once and for all. macOS is unaffected: Squirrel.Mac natively stages downloaded updates and applies them on relaunch (there `"onQuit"` and `"onNextLaunch"` behave identically).
