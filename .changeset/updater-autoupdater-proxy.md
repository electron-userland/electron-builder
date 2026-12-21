---
"electron-updater": patch
---

fix(updater): the exported `autoUpdater` behaves like the updater it stands for: `instanceof`, the `in` operator, `Object.keys`, property descriptors and repeated reads of a method give the same results as on that updater; methods stay bound to the export, so `setInterval(autoUpdater.checkForUpdates, ms)` keeps working and a listener added with `autoUpdater.quitAndInstall` can be removed with it
