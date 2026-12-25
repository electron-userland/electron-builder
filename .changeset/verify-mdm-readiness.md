---
"app-builder-lib": minor
"electron-builder": minor
---

feat(verify): `electron-builder verify --mdm` adds static MDM readiness checks: a signature with a trusted timestamp and a stapled notarization ticket for each `.app` and `.pkg` (macOS), the Info.plist bundle ID and dot-separated integer versions (any host), whether a `.pkg` is relocatable (any host, read from its PackageInfo), and for an `.msi` its timestamp, install scope and UpgradeCode (Windows). Checks that need a tool this host does not have are reported as skipped. `verify` without `--mdm` is unchanged, and no default changes.
