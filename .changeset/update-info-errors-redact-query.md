---
"electron-updater": patch
---

fix(updater): the `ERR_UPDATER_ZIP_FILE_NOT_FOUND` and `ERR_UPDATER_NO_CHECKSUM` errors name the update files by URL without the query, and the `ERR_UPDATER_NO_FILES_PROVIDED` error of an update info without files names its version
