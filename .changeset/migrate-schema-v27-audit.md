---
"electron-builder": minor
"app-builder-lib": patch
---

feat(migrate-schema): cover every v27 breaking config change

`electron-builder migrate-schema` (static and JS/TS configs) rewrites these v26 shapes, which fail v27 schema validation:

- platform-level `mac`/`mas`/`masDev`/`win`/`linux` `asarUnpack` → `<platform>.asar.unpack`, merging the root ASAR options in because a platform-level `asar` replaces the root one in v27 (in a JS/TS config, a platform `asarUnpack` next to root-level ASAR options on a platform without an `asar` of its own is left in place with a warning); root ASAR keys that have no effect under `asar: false` are removed
- `toolsets.*: null` entries are removed and the retired `toolsets.appimage: "1.0.2"` pin becomes `"1.0.3"`
- `nativeRebuilder: "legacy"`, `electronDownload.force`, and v26 `null` ("unset") values on `mac.type` / `provisioningProfile` / `binaries` / `signIgnore` / `singleArchFiles` / `x64ArchFiles` are dropped, since the v27 keys reject them; a hand-renamed `electronGet` in the v26 shape is reshaped
- GitHub publish entries are migrated in every section (e.g. `nsis.publish`), and a non-empty `tagNamePrefix` next to `vPrefixedTagName` is kept (it won in v26); an empty `tagNamePrefix`, which v26 ignored, is left as it is with an advisory to set `tagNamePrefix: "v"` to keep `v`-prefixed tags
- `win.signAndEditExecutable: false` also maps to `win.sign: false` (it skipped signing in v26), and `win.signtoolOptions` / `win.azureSignOptions` under disabled signing are dropped with a warning
- `snap` options the `snapcraft.core24` shape does not support are dropped with a warning

It warns about `squirrelWindows.customSquirrelVendorDir` (not mechanically migratable) and prints an advisory for `mac`/`mas`/`masDev` configs that rely on the tightened default entitlements. The build-time legacy-config guard names `squirrelWindows.customSquirrelVendorDir` and `electronGet.force`, and the `USE_SYSTEM_WINE` removal message points at `toolsets.wine: "system"`.
