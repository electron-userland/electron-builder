---
"app-builder-lib": minor
---

feat(blockmap): write the binary block map for electron-updater 6.9.0 and later. The v26 line reads it from 6.9.0 on, so an `electronUpdaterCompatibility` range such as `">=6.9.0"` now switches from the JSON map to the binary map (installs on electron-updater 6.x from 6.9.0 download the first update after the switch in full, once), and an app that ships electron-updater 6.9.0 or later passes the build check with it
