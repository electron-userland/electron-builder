---
"app-builder-lib": major
---

fix(msi): fail an `arm64` `msi` or `msiWrapped` build with the legacy WiX bundle instead of building an x64 MSI (#10765)

BREAKING CHANGE: with `toolsets.wix: "0.0.0"` (the WiX 4.0.0.5512 preview, which has no arm64), an `arm64` MSI build now fails with an `InvalidConfigurationError` that names the toolset, instead of silently packaging the arm64 app in an x64 MSI. Remove the pin or set `toolsets.wix: "latest"` to build a native arm64 MSI with WiX 3.14.1, or build the MSI for x64 only. x64 and ia32 builds with the legacy bundle are unchanged. See https://www.electron.build/docs/migration/v27-build-changes#msi-arm64-requires-wix-3
