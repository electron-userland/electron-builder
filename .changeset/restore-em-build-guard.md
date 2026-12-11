---
"app-builder-lib": patch
---

fix: a `build` or `directories` key under `extraMetadata` (in the config or via `-c.extraMetadata.*`) fails the build, as in v26.
An `em` option passed to the `build()` API gets a targeted error too; both errors name `-c` / `-c.directories` and link to the build-changes migration page.
