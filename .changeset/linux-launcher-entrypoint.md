---
"app-builder-lib": major
---

feat(linux)!: deb, rpm and the other fpm targets install a generated `<executableName>-launcher` script next to the executable, and their `.desktop` `Exec` key runs it; AppImage passes the flags through `AppRun` (`Exec=AppRun %U`), snap through its `command.sh` and flatpak through its `electron-wrapper`. `executableArgs` (and snap's `forceX11` flags) are written into these scripts, quoted, so a desktop-entry field code such as `%F` in `executableArgs` reaches the app as literal text (the build warns): remove it, the `Exec` key passes the opened files as `%U`. electron-builder adds `--no-sandbox` to an AppImage by default only with the legacy FUSE2 runtime (`toolsets.appimage: "0.0.0"`); otherwise `AppRun` adds it where user namespaces are unavailable, and `appImage.executableArgs: ["--no-sandbox"]` passes it always. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-launcher-entrypoint
