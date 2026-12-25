---
"app-builder-lib": patch
---

fix: with `fileOptions.files` patterns for the app directory both at the configuration root and in a platform section, the default exclusions (the output and build resources directories, lockfiles, the electron-builder configuration file, ...) and the platform's `!` patterns apply to the root patterns too. Such a build packed the output directory, with the unpacked Electron app in it, into `app.asar`. It now logs a warning once; name a default-excluded file the app needs in `fileOptions.files`
