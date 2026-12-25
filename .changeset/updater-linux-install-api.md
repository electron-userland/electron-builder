---
"electron-updater": major
---

feat(updater)!: subclasses of `DebUpdater`, `RpmUpdater` and `PacmanUpdater` see a changed protected install API. `doInstall` / `doInstallAsync` are implemented by the shared Linux updater and run the plan each updater returns from `resolveInstallPlan(installerPath)`. `runCommandWithSudoIfNeeded(commandWithArgs, elevation)` takes the elevation that `resolveElevation()` returns and returns nothing, and `sudoWithArgs()` takes no argument. In plain JavaScript, a `runCommandWithSudoIfNeeded` call without an elevation throws a `TypeError`, which fails the install. See https://www.electron.build/docs/migration/v27-developer-changes#custom-electron-updater-subclasses
