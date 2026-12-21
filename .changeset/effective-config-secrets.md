---
"app-builder-lib": patch
"builder-util": patch
---

fix: `builder-effective-config.yaml`, the debug log and the publish debug log mask every `cscLink`, `cscInstallerLink` and `pkcs11KeyUri`, the publish `requestHeaders`, and the user info (up to the last `@`, also `user:password@host` without `//`) and query parameter values of URLs anywhere in a value. The invalid configuration entry of `builder-debug.yml` leaves out the value that failed. A downloaded certificate link is named without its user info or query in its warning and in the error of a failed download. An `https` certificate link is downloaded directly to a temporary file, with its user info sent as HTTP Basic authentication. The error for a missing or unreadable certificate file, including a `snapcraft.cscLink` / `SNAP_CSC_LINK` value read as a path, names only the reason (such as `ENOENT`), never the link.
