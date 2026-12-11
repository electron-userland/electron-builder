---
"app-builder-lib": patch
---

fix(publish): an `r2` publish configuration is written to `app-update.yml` as a `generic` feed on its `publicUrl` when `electronUpdaterCompatibility` includes electron-updater versions before 7, which read no `r2` feed
