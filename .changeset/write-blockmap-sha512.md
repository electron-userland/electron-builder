---
"app-builder-lib": minor
"builder-util-runtime": patch
"electron-builder": patch
---

feat(blockmap): write `files[].blockMapSha512`, the base64 SHA-512 of the published `.blockmap`, into the update info of every artifact that publishes one (the NSIS installer, the macOS zip and the DMG). electron-updater 7.0.0-alpha.15 and later check the block map they download against it and download the update in full on a mismatch; earlier versions ignore the field, and it is not part of the signed manifest, so it is written for every `electronUpdaterCompatibility` range. The value in `latest*.yml` is taken when the update info is built, after the artifact's `artifactBuildCompleted` hooks, so it names the block map a hook generated again. `electron-builder sign-update-manifest --rehash` takes a `blockMapSha512` from the `.blockmap` next to the listed file, and removes it from the entry of a changed file that has none
