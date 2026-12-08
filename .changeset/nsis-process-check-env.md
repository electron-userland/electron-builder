---
"app-builder-lib": patch
---

fix(nsis): the running-app check of the installer and uninstaller hands the directories it looks for to PowerShell in environment variables, its PowerShell commands import their modules from `$PSHOME`, and without PowerShell it starts `tasklist` and `taskkill` directly, without `cmd.exe`, filtered per user by the user name of its process token
