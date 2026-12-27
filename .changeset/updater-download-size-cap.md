---
"builder-util-runtime": patch
"electron-updater": major
---

fix(updater): stop a full update download once it receives more bytes than the file's `size` in the update info (`ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED`)

See https://www.electron.build/docs/migration/v27-runtime-changes#full-downloads-stop-at-the-declared-size
