---
"app-builder-lib": patch
---

fix: a custom `toolsets.*.url` bundle is downloaded from the configured URL as given (unless `ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL` is set, which replaces the directory of that URL).
