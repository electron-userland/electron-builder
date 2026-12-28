---
"app-builder-lib": patch
---

fix(msi): warn that an `arm64` MSI is built as an x64 package, since the WiX bundle of electron-builder 26 has no arm64 (#10765)
