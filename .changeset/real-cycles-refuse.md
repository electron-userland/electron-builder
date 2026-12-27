---
"electron-builder-squirrel-windows": major
"electron-builder": major
"app-builder-lib": major
"builder-util": major
---

feat(toolsets)!: every toolset in `toolsets` (`appimage`, `archive`, `fpm`, `icons`, `nsis`, `sevenZip`, `squirrel`, `wine`, `winCodeSign`, `wix`) defaults to `"latest"`, the newest published bundle of that toolset (for `wine`, `"system"`), and `null` is not a valid value for them (schema validation rejects it): omit the key or set `"latest"`. electron-builder 26 resolved an unset or `null` `appimage`, `nsis`, `wine` or `winCodeSign` to its `"0.0.0"` bundle, and `wix: "0.0.0"` is the WiX 4 preview it used: pin `"0.0.0"` to keep them. The `toolsets.appimage` pin `"1.0.2"` is not offered: use `"1.0.3"`. `electron-builder migrate-schema` removes `null` entries and rewrites `"1.0.2"` to `"1.0.3"`. See https://www.electron.build/docs/migration/v27-config-changes#toolsets-null-rejected and https://www.electron.build/docs/migration/v27-build-changes#toolset-defaults-resolve-to-latest-newest-bundle
