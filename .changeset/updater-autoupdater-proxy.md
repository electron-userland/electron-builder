---
"electron-updater": patch
---

fix(updater): the exported `autoUpdater` behaves like the updater it stands for: `instanceof`, the `in` operator, `Object.keys`, property descriptors and method references give the same results as on that updater; its methods are not bound, so a callback calls them as `() => autoUpdater.checkForUpdates()`
