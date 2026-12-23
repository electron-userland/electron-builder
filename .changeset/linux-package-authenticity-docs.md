---
"electron-updater": patch
---

fix: with `allowUnverifiedLinuxPackages: false`, installing a downloaded `.deb` with apt logs a warning that apt checks no signature on a local `.deb` file and refuses only dependencies from unauthenticated repositories; verifying the `.deb` itself needs a debsig-verify/debsigs policy on the target system
