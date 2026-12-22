---
"electron-updater": minor
---

feat(updater): `verifyUpdateFile` now receives a copy of the update metadata in `updateInfo`, including the expected version in `updateInfo.version`. On next launch, the hook receives the latest manifest matched against the pending installer.
