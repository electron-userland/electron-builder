---
"app-builder-lib": major
"electron-publish": major
---

feat!: select Snap Store credentials and macOS signing identities from explicit configuration only. Publishing to the Snap Store and snap remote builds require `snapcraft.cscLink`, `SNAP_CSC_LINK` or `SNAPCRAFT_STORE_CREDENTIALS` and fail with an `InvalidConfigurationError` naming them otherwise; the `snapcraft login` session of the build machine is not used. macOS signing looks up an identity only when the configuration names one (`mac.sign.identity`, `CSC_NAME`), selects a keychain (`CSC_LINK`, `CSC_KEYCHAIN`) or sets `CSC_IDENTITY_AUTO_DISCOVERY=true` to search the keychain search list; otherwise the app is built unsigned with a warning (a `mas` build or one with `forceCodeSigning` fails). Without a named identity, a Developer ID build does not fall back to an `Apple Development` identity. See https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery and https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials
