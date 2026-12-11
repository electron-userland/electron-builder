---
"builder-util-runtime": patch
---

refactor(win): the Authenticode check passes the file path to PowerShell in an environment variable (`prepareAuthenticodeSignatureExec`), so no path is quoted into a PowerShell script
