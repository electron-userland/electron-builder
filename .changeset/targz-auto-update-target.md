---
"app-builder-lib": minor
---

feat(linux): `linux.tarGzAutoUpdate: true` makes the `tar.gz` target an auto-update target (#10747): the archive ships the files electron-updater's `TarGzUpdater` reads and is added to `latest-linux*.yml`. Needs `publish` and electron-updater 7.0.0-alpha.18 or later in the app. Off by default. See https://www.electron.build/docs/features/auto-update#linux-targz
