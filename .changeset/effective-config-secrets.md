---
"app-builder-lib": patch
"builder-util": patch
---

fix: mask every `cscLink`, `cscInstallerLink` and `pkcs11KeyUri` (only the root `cscLink` was masked), the publish `requestHeaders` and the user info (up to the last `@`, also `user:password@host` without `//`) and query parameter values of URLs anywhere in a value, in `builder-effective-config.yaml`, the debug log and the publish debug log, and leave the value that failed out of the invalid configuration entry of `builder-debug.yml`; name a downloaded certificate link without its user info or query in its warning and in the error of a failed download; download an `https` certificate link directly to a temporary file, not into the download cache, sending its user info as HTTP Basic authentication; and never show a certificate link or a `snapcraft.cscLink` / `SNAP_CSC_LINK` value read as a path in the error for a missing or unreadable file, which now names only the reason (such as `ENOENT`)
