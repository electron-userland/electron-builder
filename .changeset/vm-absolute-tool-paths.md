---
"app-builder-lib": patch
"electron-builder": patch
"builder-util-runtime": patch
---

Start Windows PowerShell from `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (for Windows code signing, package-manager commands and `create-self-signed-cert`) and PowerShell 7 from `%ProgramFiles%\PowerShell\7\pwsh.exe` on Windows and from the install location of Microsoft's package on macOS and Linux; `SystemRoot` and `ProgramFiles` must be drive-absolute paths.
