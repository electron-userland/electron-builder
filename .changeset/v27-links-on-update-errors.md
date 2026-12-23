---
"electron-updater": patch
"app-builder-lib": patch
---

fix: end the unsigned-manifest, invalid-signature and missing web-package checksum errors, the no-key warning and the warning for a full installer downloaded while `disableWebInstaller` is set to false (logged once per updater instance) with a migration-doc link; the nsis-web installer's abort for an update started without `--package-file` no longer prints a link
