---
"electron-builder-squirrel-windows": patch
---

fix(squirrel): SyncReleases gets `remoteToken` through its `--token` option, which debug logs and failure messages show as a fingerprint, like other secret arguments
