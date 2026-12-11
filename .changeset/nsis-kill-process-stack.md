---
"app-builder-lib": major
---

fix(nsis)!: `KILL_PROCESS` pops the exit code of the command it runs and leaves `$0`, `$1` and the stack as it found them, so a custom NSIS script (`nsis.include` / `nsis.script`), such as a `customCheckAppRunning` macro, pops no value after `!insertmacro KILL_PROCESS` and reads no exit code from `$0` after it: a `Pop` there takes one of the script's own values. See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-running-app-check
