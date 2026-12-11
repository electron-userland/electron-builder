---
"builder-util": patch
"builder-util-runtime": patch
"electron-updater": patch
"electron-builder": patch
"app-builder-lib": patch
---

Log redaction, request and input checks, and a migrate-schema fix:

- `builder-util` `removePassword`: redact single-letter/URI secret flags (`security … -k <password>`, `osslsigncode -key <pkcs11-uri?pin-value=…>`) and whitespace-containing secrets in debug logs, and make the `/b … /c` block-redaction regex run in linear time.
- `builder-util-runtime` `httpExecutor`: the `maxRedirects` guard counts every redirect, so a redirect loop fails the request after 10 redirects.
- `electron-updater` `GitLabProvider`: the GitLab token goes to a channel-file request on another origin than the GitLab host only when the app's `autoUpdater.crossOriginHeaders` keeps it, so an off-host `direct_asset_url` in the release JSON does not receive the token unless the app allows it.
- `app-builder-lib`: validate `executableName` before interpolating it into the generated Flatpak launcher, contain custom-toolset extraction within the cache dir, and XML-escape MSI file-association `ext`/`description`.
- `electron-builder` `migrate-schema`: auto-remove the removed `linux.syncDesktopName` flag.
