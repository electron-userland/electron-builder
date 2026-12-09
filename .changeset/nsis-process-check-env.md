---
"app-builder-lib": patch
---

fix(nsis): the running-app check of the installer and uninstaller hands the directories it looks for to PowerShell in environment variables, which it removes once the check is done (a later `FIND_PROCESS` or `KILL_PROCESS` with PowerShell matches no process), its PowerShell commands import their modules from `$PSHOME`, and without PowerShell it starts `tasklist` and `taskkill` directly, without `cmd.exe`, filtered per user by the user name of its process token; with PowerShell it finds a single running process of the app, and without PowerShell an app whose executable name holds a single quote; `KILL_PROCESS` keeps the stack balanced: it pops the exit code of the command it runs and leaves the stack as it found it, so a `customCheckAppRunning` macro pops no value after it (one that does pops one of its own values)
