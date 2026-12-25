---
"app-builder-lib": major
---

feat(mac): with Electron 41 and later, embed the digest of the `ElectronAsarIntegrity` hashes in `Info.plist` into the Electron Framework (signed again ad hoc afterwards), which Electron checks those hashes against when the `enableEmbeddedAsarIntegrityValidation` fuse is on; on by default, `mac.asarIntegrityDigest: false` opts out (#9648)

With Electron 41 and later the Electron Framework is patched and signed again ad hoc after `afterPack`: set `mac.asarIntegrityDigest: false` if you sign the app in `afterPack`, change `app.asar` or `Info.plist` after it, or merge separately built x64 and arm64 apps with `@electron/universal` yourself (the build warns when an `afterPack` hook is set).

See https://www.electron.build/docs/migration/v27-runtime-changes#macos-asar-integrity-digest
