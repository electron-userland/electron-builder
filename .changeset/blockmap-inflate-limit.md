---
"electron-updater": patch
---

fix(updater): a blockmap inflates to at most a limit derived from the update's size, and an embedded blockmap's size is validated before it is read; a blockmap over the limit, or an embedded one of invalid size, falls back to a full download
