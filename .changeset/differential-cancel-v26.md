---
"electron-updater": patch
---

fix(updater): a cancelled differential download (multi-range included) aborts its range requests and settles with a CancellationError instead of downloading to the end or falling back to a full download
