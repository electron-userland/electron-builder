---
"app-builder-lib": major
---

fix(win): fail the build when the signed NSIS installer (or nsis-web stub) is not signed by a certificate matching the publisherName that electron-updater verifies updates against

See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-is-validated-against-the-signing-certificate
