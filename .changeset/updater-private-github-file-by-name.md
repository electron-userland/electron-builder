---
"electron-updater": patch
---

fix(updater): pick the update file by its name in the update manifest when its download URL does not end with that name, as with a private GitHub repository (whose release assets are downloaded from API URLs), a GitLab release link or a custom provider, instead of taking the first file listed

- An x64 app installs its own installer, not the arm64 or ia32 installer listed before it.
- A deb, rpm or pacman app downloads its own package, not the AppImage or another package listed before it, and a mac app downloads its zip, not the dmg listed before it.
- An arch in a directory that every file's download URL or URL in the update manifest has (the owner or name of the repository, a release tag, or the feed's base path) does not count as the arch of every file, so an x64 Mac gets its update instead of failing with `ERR_UPDATER_NO_FILES_PROVIDED` when the repository or feed is named for arm64.
- A Linux or mac app whose release lists only other package types (such as a deb and an rpm for an AppImage app, or a dmg and a pkg for a mac app) fails with `ERR_UPDATER_UPDATE_FILE_NOT_FOUND` or `ERR_UPDATER_ZIP_FILE_NOT_FOUND` instead of downloading one of them.
