---
"app-builder-lib": patch
---

fix(nsis): the running-app check of the installer and uninstaller hands the directories it looks for to PowerShell in environment variables, which it removes once the check is done (a later `FIND_PROCESS` or `KILL_PROCESS` with PowerShell matches no process), its PowerShell commands import their modules from `$PSHOME` and skip the process of the installer or uninstaller itself (an uninstaller run in place with `_?=` neither takes itself for the running app nor ends itself), and without PowerShell it starts `tasklist` and `taskkill` directly, without `cmd.exe`, filtered per user by the user name of its process token; without PowerShell it finds an app whose executable name holds a single quote; `KILL_PROCESS` keeps the stack balanced: it pops the exit code of the command it runs and leaves the stack as it found it, so a `customCheckAppRunning` macro pops no value after it (one that does pops one of its own values)
