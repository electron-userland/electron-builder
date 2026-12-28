---
"electron-updater": patch
---

fix(updater): an update file name that is empty, `.` or `..`, or contains `/`, `\` or a NUL character fails with `ERR_UPDATER_INVALID_FILE_NAME`
