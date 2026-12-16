---
"app-builder-lib": patch
---

fix(msi): warn that an `arm64` MSI is built as an x64 package (#10765)

The WiX bundle that electron-builder 26 uses has no arm64, so the `msi` target packages an arm64 app in an x64 MSI. The build now says so once, with a link to the v27 migration note: electron-builder 27 builds a native arm64 MSI with the WiX 3.14.1 toolset and fails this build with the legacy bundle.
