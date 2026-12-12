---
"app-builder-lib": patch
"builder-util-runtime": patch
"electron-updater": patch
---

fix: the build warning for a `generic` publish `url` with a query string and electron-updater's warning for a download that does not get the feed query name only the query parameters that have a value: a part without a name, or with nothing but `=` after its first `=` (a bare token such as `?token`, `?=token`, `?YWI=` or `?dGVzdA==`, or a name with an empty value such as `?token=`), is counted as `1 value without a name`. The effective configuration (`builder-effective-config.yaml`, the debug output) writes a bare token, with or without base64 padding, and a name with an empty value as `<redacted>`
