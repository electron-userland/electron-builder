---
"app-builder-lib": major
---

feat(win)!: a configured `win.sign.publisherName` must match the certificate electron-builder signs with

When electron-builder knows the subject of the certificate it signs with, the build fails with an `InvalidConfigurationError` before anything is signed if no `win.sign.publisherName` entry matches that subject the way electron-updater matches the signer of an update: every attribute of a distinguished-name entry must equal the certificate's. One matching entry is enough, so a list that names the old and the new certificate of a rotation passes. The check does not run where the subject is not known (a custom `win.sign.sign` hook, Azure Trusted Signing, PKCS#11 without an extractable certificate, a certificate file without a CN) or for `publisherName: null`, which fails a build that writes `app-update.yml` unless the publish configuration has a `publisherName` or `win.verifyUpdateCodeSignature` is `false`. See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-is-validated-against-the-signing-certificate
