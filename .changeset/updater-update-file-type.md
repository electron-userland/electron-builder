---
"electron-updater": major
---

fix(updater)!: each updater downloads only an update file of its own type (`.exe`, `.zip` on macOS, `.AppImage`, `.deb`, `.rpm` or `.pacman`), told by its URL path or its `url` in the update info, and the AppImage updater replaces the installed AppImage only with an ELF executable for the arch of the app; an update without such a file fails with an error that links to https://www.electron.build/docs/migration/v27-runtime-changes#update-file-type
