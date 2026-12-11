---
"electron-builder": patch
"app-builder-lib": patch
---

fix(migrate-schema): `migrate-schema` removes a `snap` key next to a `snapcraft` that is set without merging it (v26 built from `snapcraft` and ignored `snap`) and keeps `snap.artifactName` / `snap.publish` on `snapcraft`, where the snap target reads them; reads `electron-builder.json` as JSON5, as the build does; removes `win.signtoolOptions: null` and `win.azureSignOptions: null`; migrates GitHub tag options under `snapcraft.<base>.publish`; moves extra `win.azureSignOptions` keys that are `true` or a number into `win.sign.additionalMetadata` as strings and removes the ones set to `null`, `false` or `0`; and, for a static config, names the files it `extends` that still use v26 options. The build-time check for v26 options names a root-level `disableDefaultIgnoredFiles` and a GitHub `vPrefixedTagName` in the `publish` of every section, and its error names the files a configuration extends. `electron-builder` declares `json5` and `js-yaml`, which `migrate-schema` loads, in its own dependencies.
