---
"app-builder-lib": patch
---

fix(nsis): the running-app check of the installer and uninstaller hands the directories it looks for to PowerShell in environment variables, its PowerShell commands import their modules from `$PSHOME`, and its `cmd.exe` calls run with `/D`
