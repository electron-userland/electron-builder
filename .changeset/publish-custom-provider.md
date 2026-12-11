---
"electron-builder": patch
"app-builder-lib": patch
---

fix(publish): `electron-builder publish -f` and the `publish()` / `publishArtifactsWithOptions()` API upload with a `custom` publish provider instead of failing with "Cannot read properties of null (reading 'type')" and uploading nothing for every entry of the `publish` list, and a custom publisher that reads the packager's app info gets the app's info, including the `-v` build version
