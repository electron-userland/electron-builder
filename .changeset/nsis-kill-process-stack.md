---
"app-builder-lib": major
---

fix(nsis)!: `KILL_PROCESS` pops the exit code of the command it runs and leaves `$0`, `$1` and the stack as it found them, so a custom NSIS script (`nsis.include` / `nsis.script`), such as a `customCheckAppRunning` macro, pops no value after `!insertmacro KILL_PROCESS` and reads no exit code from `$0` after it: a `Pop` there takes one of the script's own values. `$IsPowerShellAvailable` is `2` after a PowerShell availability probe that timed out (`FIND_PROCESS` then finds the app by image name through `tasklist`, and `KILL_PROCESS` ends it only through its path-filtered PowerShell command), so a custom script that runs `taskkill` itself whenever `$IsPowerShellAvailable` is not `0` should run it only where it is `1`. A build with a custom NSIS script logs a warning about both once. See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-running-app-check
