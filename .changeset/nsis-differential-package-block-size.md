---
"app-builder-lib": minor
---

feat(nsis): `nsis.differentialPackageBlockSize` — the LZMA2 block size, in KiB, of the differential-aware app package of the `nsis` and `nsis-web` targets: `64`, `128`, `256`, `512`, `1024`, `2048` or `4096` (the default, exactly what was fixed before). Each release changes a few bytes at both ends of the main executable (PE checksum, version resource, signature), and with 4 MiB blocks that re-downloads megabytes of an unchanged Electron binary. Measured on one app with a stored asar: `1024` cut the differential update from 2.01 MB to 0.74 MB for a 2.5% larger package, `256` to 0.32 MB for 8.3%. An invalid value, or the option together with `differentialPackage: false`, fails the build. Needs no particular electron-updater version.
