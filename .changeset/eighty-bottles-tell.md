---
"electron-builder": major
"app-builder-lib": major
---

feat!: the asar options are grouped under `asar` (`AsarOptions | boolean | null`, at the root and in each platform section): `asarUnpack` (root and per platform) → `asar.unpack`, `disableSanityCheckAsar` → `asar.disableSanityCheck`, `disableAsarIntegrity` → `asar.disableIntegrity`. A platform-level `asar` replaces the root `asar`, its `unpack` patterns and flags included (electron-builder 26 added a platform `asarUnpack` to the root patterns). `asar: true` (or unset) enables ASAR and `asar: false` disables it. A configuration that sets one of the removed keys fails the build, naming its replacement; `electron-builder migrate-schema` moves them. See https://www.electron.build/docs/migration/v27-config-changes#asar-options-asar
