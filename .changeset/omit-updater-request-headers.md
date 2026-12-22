---
"electron-updater": minor
---

feat(updater): omit request headers set to `null` or `undefined` in `autoUpdater.requestHeaders`, allowing apps to opt out of `x-user-staging-id` while keeping local staged rollouts.
