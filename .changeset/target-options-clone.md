---
"app-builder-lib": patch
---

fix: merging a target's options with the platform options (`mac`, `win`, `linux`) or with `nsis` leaves those options unchanged, so a target such as `pkg`, `squirrelWindows`, `nsisWeb` or a snap core (`snapcraft.core24`, ...) does not change the `publish` settings of the other targets of its platform
