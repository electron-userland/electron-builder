---
"electron-updater": minor
---

feat: `installPendingUpdateIfAvailable()` takes optional `InstallPendingUpdateOptions` (`isSilent`, `isForceRunAfter`, both default `true`), so an app installing a deferred update at launch can show the NSIS installer's progress window instead of installing silently
