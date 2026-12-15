---
"electron-updater": patch
"builder-util-runtime": patch
---

fix: replace non-null assertions with explicit checks in updater runtime code: an empty GitHub Atom feed response fails with `ERR_UPDATER_INVALID_RELEASE_FEED`, and a multi-range response part that follows a part without a task with `ERR_DATA_SPLITTER_TASK_INDEX_IS_NULL`, instead of a `TypeError`
