---
"app-builder-lib": major
"electron-builder": major
"builder-util-runtime": patch
---

feat!: start system tools by absolute path, never by looking them up on `PATH`: Windows PowerShell from `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (for Windows code signing, package-manager commands and `create-self-signed-cert`) and PowerShell 7 from `%ProgramFiles%\PowerShell\7\pwsh.exe` on Windows and from the install location of Microsoft's package on macOS and Linux; `SystemRoot` and `ProgramFiles` must be drive-absolute paths. A build that needs a PowerShell 7 installed in another location fails with an `InvalidConfigurationError` until `toolsets.executables.pwsh` names it. See https://www.electron.build/docs/migration/v27-build-changes#host-programs-absolute-paths
