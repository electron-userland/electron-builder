---
"app-builder-lib": major
"builder-util": major
"dmg-builder": patch
"electron-builder": major
"electron-builder-squirrel-windows": major
"electron-publish": major
"electron-updater": patch
---

feat!: electron-builder starts the host programs it uses only from an absolute path, never by looking up a name on `PATH`: PowerShell, Wine, Mono (Squirrel.Windows on macOS and Linux), `prlctl`, `productbuild`, `pkgbuild`, `codesign`, `hdiutil`, `tiffutil`, `sips`, `actool`, `zip`, `notarytool` (passed to `@electron/notarize` as `notarytoolPath`, located with `/usr/bin/xcrun` by default), `lzip`, `snapcraft`, `flatpak` and `flatpak-builder`. Each comes from its default install locations or from the `toolsets.executables` map, whose entries are `file://` URIs, or lists of them, that replace the defaults for that program. A program installed in another location (e.g. on NixOS, under a custom prefix or with Linuxbrew) fails the build with an `InvalidConfigurationError` that names the locations tried; set its `file://` URI in `toolsets.executables`. `snapcraft upload` gets the store credentials but no other secret. The NSIS installer starts `tasklist` and `taskkill` from `$SYSDIR` (and passes the force flag in per-machine mode), the AppImage launcher runs the dialog tool it checked by its absolute path, and electron-updater on macOS starts `/usr/sbin/sysctl` and `/usr/bin/uname`. See https://www.electron.build/docs/migration/v27-build-changes#host-programs-absolute-paths
