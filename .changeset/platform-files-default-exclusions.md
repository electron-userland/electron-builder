---
"app-builder-lib": minor
---

fix: the default exclusions (the output and build resources directories, lockfiles, the electron-builder configuration file, ...) apply to every `fileOptions.files` pattern for the app directory. With patterns both at the configuration root and in a platform section, v26 packed the output directory, with the unpacked Electron app in it, into `app.asar`, and the platform's `!` patterns excluded nothing from the root ones. Configurations without a platform section change too: patterns after a FileSet for another directory and a FileSet that copies the app directory to another folder get the exclusions, `dist/**` no longer packs `dist/*-unpacked`, and in a two-package structure the output directory is excluded where it is, so `app/dist` is packed when the output directory is `dist`. Affected builds log a warning once; see https://www.electron.build/docs/migration/v27-build-changes#platform-files-are-merged-with-the-root-ones
