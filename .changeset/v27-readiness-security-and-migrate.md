---
"builder-util": patch
"builder-util-runtime": patch
"electron-updater": patch
"electron-builder": patch
"app-builder-lib": patch
---

Log redaction, request and input checks, and a migrate-schema fix:

- `builder-util` `removePassword` masks the values of secret command-line arguments in debug logs.
- `builder-util-runtime` `httpExecutor`: the `maxRedirects` guard counts every redirect, so a redirect loop fails the request after 10 redirects.
- `app-builder-lib`: validate `executableName` before interpolating it into the generated Flatpak launcher, contain custom-toolset extraction within the cache dir, and XML-escape MSI file-association `ext`/`description`.
- `electron-builder` `migrate-schema`: auto-remove the removed `linux.syncDesktopName` flag.
