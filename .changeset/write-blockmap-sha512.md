---
"app-builder-lib": minor
"builder-util-runtime": patch
---

feat(blockmap): write `files[].blockMapSha512`, the base64 SHA-512 of the published `.blockmap`, into the update info of every artifact that publishes one (the NSIS installer, the macOS zip). electron-updater 7.0.0-alpha.15 and later check the block map they download against it and download the update in full on a mismatch; earlier versions ignore the field, and it is not part of the signed manifest, so it is written for every `electronUpdaterCompatibility` range
