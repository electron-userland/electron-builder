---
"app-builder-lib": major
"electron-builder": major
---

feat!: remove `customNsisBinary` / `customNsisResources` in favour of `toolsets.nsis` and `installerDebugLogging`; hint `--config` in `migrate-schema`

`nsis.customNsisBinary` (also on `nsisWeb` / `portable`), `customNsisResources` and the exported `CustomNsisBinary` type are removed, and a config that sets one of the keys fails the build with a message naming the replacement:

- a custom NSIS build moves to `toolsets.nsis: { url, checksum, version }`, which accepts the url and the base64 SHA-512 checksum of an electron-builder 26 configuration (see https://www.electron.build/docs/toolsets#custom-toolset-checksum); the bundle must contain the NSIS plugins (`plugins/` or `windows/Plugins/`), which electron-builder 26 read from a separate resources bundle
- `customNsisBinary.debugLogging` becomes `nsis.installerDebugLogging` (also on `nsisWeb`). It needs a log-enabled NSIS (`makensis` and stubs compiled with `NSIS_CONFIG_LOG=yes`): the default `toolsets.nsis` (`"latest"`, `"2.0.4"`) downloads its log-enabled bundle when the option is on, a custom `toolsets.nsis` bundle must be log-enabled itself, and with `toolsets.nsis` pinned to `"0.0.0"` or `"1.2.1"`, which have no log-enabled bundle, the build fails with an `InvalidConfigurationError`.

`electron-builder migrate-schema` (static and JS/TS configs) moves `debugLogging` to `installerDebugLogging` (dropping it, with a warning, for `portable`, where it had no effect) and removes a `customNsisBinary` that sets nothing else. It leaves a custom bundle in place and warns, without printing its url or checksum, because the bundle itself has to change. See https://www.electron.build/docs/migration/v27-config-changes#customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis

Any custom toolset (`toolsets.<name>: { url, checksum }`) with a checksum that is neither a SHA-256 hex value nor a base64 SHA-512 (for example a `sha256:` prefixed value) fails with a configuration error linking to https://www.electron.build/docs/toolsets#custom-toolset-checksum before anything is downloaded. An uppercase hex value is lowercased.

When `migrate-schema` finds no config, its error lists every auto-detected file name (including `electron-builder.mjs`) and says that a config file with another name needs `--config <path>`.
