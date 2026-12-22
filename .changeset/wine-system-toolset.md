---
"app-builder-lib": major
---

feat(toolsets)!: `toolsets.wine` defaults to `"system"`, the Wine installed on the build machine, so on macOS the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing require Wine (`brew install --cask wine-stable`), and the `appx` and `msix` targets and signing with a certificate from the certificate store require a Parallels Windows VM, or PowerShell 7 and Wine

`"system"` runs Windows tools with the Wine installed on the build machine, started by absolute path from its default install locations or `toolsets.executables.wine`, never looked up on `PATH`; it replaces the removed `USE_SYSTEM_WINE` variable.

**Behaviour change:** `"latest"`, the default, resolves to `"system"`; on macOS, electron-builder 26 downloaded the Wine 4.0.1 bundle (`"0.0.0"`). The `wine@1.0.1` bundles ship no PE builtins and cannot run Windows binaries; `toolsets.wine: "1.0.1"` downloads for anyone pinning it.

See https://www.electron.build/docs/migration/v27-build-changes#toolset-defaults-resolve-to-latest-newest-bundle
