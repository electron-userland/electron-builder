---
"app-builder-lib": minor
---

feat(linux): `linux.tarGzAutoUpdate` makes the `tar.gz` target an auto-update target (#10747). With `publish` configured, the archive ships `resources/app-update.yml`, `resources/package-type` (`tar.gz`) and `resources/package-files.json` (the list of everything in the archive), and it is added to `latest-linux*.yml` after the other Linux targets of the build (electron-updater 6.6.2 and older would otherwise install it over an AppImage). These files are put into the archive only, not into the app directory that the other targets of the build package. Only when `electronUpdaterCompatibility` includes no electron-updater before 7.0.0-alpha.18, prereleases included, which has no `TarGzUpdater`: the default `">=7"` does not qualify, `">=7.0.0-alpha.18"` does; otherwise the build warns and builds the archive as before. Off by default: without it nothing changes.
