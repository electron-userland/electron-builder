---
"app-builder-lib": patch
---

fix(nsis): update the default `nsis` toolset to `2.0.4` (NSIS 3.13 compiled from source, with the plugin and `elevate.exe` license files and the Unicode `nsisunz` fix). The release has two bundles, and electron-builder picks `nsis-bundle-3.13-log.tar.gz` (`makensis` and stubs compiled with `NSIS_CONFIG_LOG=yes`) when `installerDebugLogging` is on and `nsis-bundle-3.13.tar.gz` otherwise, so `installerDebugLogging` works with the default toolset. Pinning `toolsets.nsis` to `"1.2.1"` or `"0.0.0"` selects the bundles of those versions, which are not log-enabled. With every bundle, the MinGW-built 2.0.4 stubs included, the uninstaller is extracted from the installer without running it (no Wine needed on macOS and Linux)
