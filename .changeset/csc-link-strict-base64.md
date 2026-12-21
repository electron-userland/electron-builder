---
"builder-util": major
"app-builder-lib": major
"electron-builder": major
---

fix(signing)!: a base64 `CSC_LINK` / `WIN_CSC_LINK` / `CSC_INSTALLER_LINK` / `SNAP_CSC_LINK` / `cscLink` / `cscInstallerLink` value must be valid standard base64; line breaks are ignored (encode the certificate on one line with `base64 < certificate.p12 | tr -d '\n'` or `openssl base64 -A`). A value with surrounding quotes, URL-safe characters (`-`, `_`), missing padding or other stray characters fails the build with an `InvalidConfigurationError` that does not print the value; builder-util's `decodeCscLinkBase64` throws it, and builder-util adds the strict `decodeStrictBase64` helper. See https://www.electron.build/docs/migration/v27-build-changes#csc-link-standard-base64
