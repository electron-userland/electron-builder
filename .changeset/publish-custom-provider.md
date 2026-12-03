---
"electron-builder": patch
"app-builder-lib": patch
---

fix(publish): `electron-builder publish -f` and the `publish()` / `publishArtifactsWithOptions()` API upload with a `custom` publish provider instead of failing with "Cannot read properties of null (reading 'type')" and uploading nothing for every entry of the `publish` list, and the custom publisher can read the app's version from `context.packager.appInfo` (new `Packager.setAppInfo`, for a Packager that does not build)
