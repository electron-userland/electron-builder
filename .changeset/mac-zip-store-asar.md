---
"app-builder-lib": minor
---

feat(mac): `mac.differentialPackage: "store-asar"` — lay the macOS update zip out for differential updates, as `nsis.differentialPackage: "store-asar"` does for the NSIS package: `Contents/Resources/app.asar` (and, in a universal app with an asar per arch, `app-x64.asar` and `app-arm64.asar`) is stored uncompressed (and cut into finer blocks in the block map) and no entry but the app bundle's own carries a modification time, so the files that did not change are byte-identical in two releases and an app-code change downloads its changed blocks instead of the whole deflated asar. Opt-in (the default, `"compressed"`, writes the zip as before): the zip grows by what deflating the asar saved, and the unpacked files are dated 1980-01-01. The build fails when `electronUpdaterCompatibility` includes electron-updater versions before 6.3.0, which download a macOS zip in full. Backed by `ArchiveOptions.fixedTimestamps` in `archive()`.
