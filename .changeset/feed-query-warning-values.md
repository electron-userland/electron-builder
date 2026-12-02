---
"app-builder-lib": patch
"builder-util-runtime": patch
"electron-updater": patch
---

fix: the build warning for a `generic` publish `url` with a query string and electron-updater's warning for a download that does not get the feed query count a query part without a name (a bare token such as `?token`, `?=token` or `?dGVzdA==`, with base64 padding) as `1 value without a name` instead of printing it as a parameter name, and the effective configuration (`builder-effective-config.yaml`, the debug output) masks a bare token with base64 padding as a whole (`?<redacted>`) instead of keeping it up to its first `=`
