---
"electron-updater": minor
---

feat(linux): `TarGzUpdater` updates an app that was extracted from a `tar.gz` archive, built with `linux.tarGzAutoUpdate`, into a folder the user can write to (#10747). It replaces the whole install folder and refuses to when that folder holds anything but the app. See https://www.electron.build/docs/features/auto-update#linux-targz
