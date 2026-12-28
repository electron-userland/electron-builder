---
"app-builder-lib": patch
---

fix: apply the default exclusions (the output and build resources directories, `.git`, lockfiles, the electron-builder configuration file, ...) also to the root `files` patterns when a platform section has `files` patterns too, or when a FileSet for another directory comes first. Such a build packed these files into `app.asar`, the unpacked app included. A build with patterns in both places logs a warning once; copy a folder the app needs with a FileSet, e.g. `{ "from": "build", "to": "build" }`
