---
"app-builder-lib": patch
---

fix(snap): keep `chrome-sandbox` in the shared `linux-unpacked` dir when building a core18/core20/core22 template snap, so a deb, rpm or AppImage built in the same run ships it. The snap omits `chrome-sandbox`: the `mksquashfs` input list filters it out.
