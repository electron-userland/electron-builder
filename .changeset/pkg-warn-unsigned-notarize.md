---
"app-builder-lib": patch
---

fix(pkg): warn at build time when no Developer ID Installer identity is found but notarization is configured, since the unsigned package will be rejected by notarization
