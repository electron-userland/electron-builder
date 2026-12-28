---
"app-builder-lib": major
---

feat(mac)!: the default entitlements grant `com.apple.security.cs.allow-jit` only, without `com.apple.security.cs.allow-unsigned-executable-memory` and `com.apple.security.cs.disable-library-validation`. Nested binaries use `@electron/osx-sign`'s Chromium-derived per-file defaults, MAS builds use its sandboxed defaults, and ad-hoc builds use a dedicated entitlements file. A post-sign check warns about foreign-signed binaries in `app.asar.unpacked` and `Contents/PlugIns`. See https://www.electron.build/docs/migration/v27-runtime-changes#macos-default-entitlements-tightened
