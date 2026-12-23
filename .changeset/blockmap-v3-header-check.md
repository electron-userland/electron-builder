---
"builder-util-runtime": patch
"electron-updater": patch
---

fix(updater): a v3 blockmap's header (the size limit derived from the update's size, exact length, the update's file size) and tables are checked before its records are decoded or range-fetched, and decoded records are kept compact; a map that fails a check falls back to a full download
