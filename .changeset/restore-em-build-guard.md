---
"app-builder-lib": patch
---

fix: a `build` or `directories` key under `extraMetadata` (in the config or via `-c.extraMetadata.*`) fails the build again, as in v26; the 27.0.0 alphas silently dropped or shipped it, or failed with a misleading package.json error.
An `em` option passed to the `build()` API gets a targeted error too; both errors name `-c` / `-c.directories` and link to the build-changes migration page.
