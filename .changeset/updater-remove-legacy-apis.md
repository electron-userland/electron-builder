---
"electron-updater": major
---

feat(updater)!: `UpdateCheckResult.versionInfo` (replaced by `updateInfo`) and the protected `BaseUpdater.quitAndInstallCalled` are removed; plain JavaScript code that uses them gets `undefined` and a warning naming the replacement. Changed protected members of custom updater subclasses: `AppUpdater._logger` is private in TypeScript (log with `this.log`, which never throws, and set the logger through `this.logger`); `BaseUpdater.spawnSyncLog()` returns nothing and does not capture the command's output (run a command whose output you need with `child_process.execFileSync`). In plain JavaScript, `spawnSyncLog()` returns `undefined`. See https://www.electron.build/docs/migration/v27-runtime-changes#updater-subclass-protected-members
