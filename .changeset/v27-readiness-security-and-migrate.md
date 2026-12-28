---
"builder-util": patch
"builder-util-runtime": patch
"electron-updater": patch
"electron-builder": patch
"app-builder-lib": patch
---

Log redaction, request and input checks, and a migrate-schema fix:

- `builder-util` `removePassword` masks the values of secret command-line arguments in debug logs.
- `builder-util-runtime` `httpExecutor`: a request that is redirected more than 10 times fails with `Too many redirects (> 10)`.
- `app-builder-lib`: the build rejects an `executableName` that the Flatpak launcher script cannot hold, extracts a custom toolset archive only inside the cache directory, and escapes MSI file-association `ext` and `description` in the WiX project.
- `electron-builder` `migrate-schema`: auto-remove the removed `linux.syncDesktopName` flag.
