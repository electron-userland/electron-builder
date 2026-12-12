# Migration Guide

## v26 → v27

v27 migrates the entire electron-builder package ecosystem to **native ES modules** and requires **Node.js >=22.12.0**. Alongside ESM, this release hard-deletes the deprecated APIs that had accumulated since v22 and reorganizes several configuration properties into clearer groupings.

**Every project needs Node.js 22.12.0 or later and one run of `electron-builder migrate-schema`. A project that ships auto-updates also has to:**

- set `autoUpdater.crossOriginHeaders` in the app before its first update check (e.g. `autoUpdater.crossOriginHeaders = () => []`) and depend on electron-updater 7, or keep electron-updater 6 and set `"electronUpdaterCompatibility": ">=6"` ([cross-origin headers](https://www.electron.build/docs/migration/v27-runtime-changes#cross-origin-headers), [block map format](https://www.electron.build/docs/migration/v27-build-changes#block-map-format-follows-electronupdatercompatibility));
- give every pipeline that publishes an update-manifest signing key (`electron-builder create-update-key`, then `ELECTRON_BUILDER_UPDATE_SIGN_KEY`), or set `updateManifest: false` ([signed update manifests](https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required));
- for an unsigned Windows `nsis` / `nsis-web` build that writes `app-update.yml` (from a publish configuration, or a GitHub `repository` in `package.json`), set `win.sign.publisherName`, or `win.verifyUpdateCodeSignature: false` if its updates are not Authenticode-signed ([missing `publisherName`](https://www.electron.build/docs/migration/v27-build-changes#missing-publishername-fails-update-verification)).

The `build()` API is unchanged and CJS `require()` from the package root continues to work on Node >=22.12 for the build tools; in the app, an unbundled CommonJS main process needs Electron 34.5 or later to `require()` electron-updater 7 ([electron-updater 7 is an ES module](https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-esm)). Renamed or restructured config keys are rewritten by `electron-builder migrate-schema` (Step 0); a few type exports were renamed, and several runtime defaults changed — see the breaking-changes page.

> **⚠️ Read the breaking changes before upgrading:** **[electron.build/docs/migration/v27-breaking-changes](https://www.electron.build/docs/migration/v27-breaking-changes)** — the authoritative catalogue of everything that changed.

Step-by-step walkthrough: **[electron.build/docs/migration/v26-to-v27](https://www.electron.build/docs/migration/v26-to-v27)**

Upgrading from a v27 prerelease (`27.0.0-alpha.*`)? Also read **[Upgrading from a v27 prerelease](https://www.electron.build/docs/migration/v27-breaking-changes#upgrading-from-a-v27-prerelease)**.

> **Toolsets default to `"latest"`.** In v27 every `toolsets.*` property defaults to the **newest published bundle**: an unset property and the literal `"latest"` both resolve to the latest version for that toolset (`null` is rejected by the schema; `migrate-schema` removes it). The effective defaults moved (v26 defaulted to the legacy bundles) — `wine` → `"system"` (the Wine installed on the build machine, from its install locations or `toolsets.executables.wine`; **a macOS build needs Wine installed for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing**), `winCodeSign` → `1.3.3` (adds Azure Trusted Signing `dlib` + .NET 8), `appimage` → `1.2.1` (static FUSE3 runtime, `unsquashfs`), `nsis` → `2.0.4` (NSIS 3.13), `icons` → `1.2.3`, `archive` → `1.0.0` (new; replaces the linux-tools-mac bundle and bundles `rpmbuild`), `sevenZip` → `1.1.0`; `fpm` → `2.3.1` (fpm 1.18.0, Ruby 3.4.12). Pin `winCodeSign`, `nsis`, `appimage`, `wine` or `wix` to `"0.0.0"` for a legacy bundle. Because `winCodeSign` defaults to `1.3.3`, Azure Trusted Signing uses the faster `signtool /dlib` path automatically — pin `winCodeSign` below `1.3.0` only to force the legacy PowerShell path.

### Step 0: run the automated migrator

Before upgrading, let the built-in command rewrite your config (`package.json` build key, `electron-builder.json`/`.json5`/`.yml`/`.yaml`, or a `.js`/`.ts`/`.cjs`/`.mjs` config) in place:

```bash
electron-builder migrate-schema           # apply changes
electron-builder migrate-schema --dry-run # preview only
```

It finds a `build` object in `package.json` or an `electron-builder.{yml,yaml,json,json5,toml,js,cjs,mjs,ts}` file in the project root. If your config file has another name (for example one you pass as `electron-builder --config my-config.cjs`), pass it with `--config`: `electron-builder migrate-schema --config my-config.cjs`. For a build script that passes its configuration to `build({ config })`, pass the script: `electron-builder migrate-schema --config scripts/build.mjs`. It rewrites only that one file. If it `extends` another config file of your project, `migrate-schema` names that file when it has v26 options to rewrite: run `electron-builder migrate-schema --config <that file>` for it as well.

It handles every config-level breaking change that has a mechanical v27 equivalent: `electronCompile`, `framework`/`nodeVersion`/`launchUiVersion`, `disableDefaultIgnoredFiles`, `linux.syncDesktopName`, the `nativeModules` grouping, ASAR consolidation (`asarUnpack` → `asar.unpack` at the root and per platform, `disableSanityCheckAsar` → `asar.disableSanityCheck`, `disableAsarIntegrity` → `asar.disableIntegrity`, legacy `asar-unpack`/`asar.unpackDir` keys), macOS signing consolidation (`mac.identity`/`type`/`entitlements`/`hardenedRuntime`/etc. → `mac.sign.*`, `signIgnore` → `sign.ignore`, `gatekeeperAssess` removed), `mac.universal` consolidation, `files`/`extraResources`/`extraFiles` → `fileOptions` (at the root and per platform), `includePdb` → `fileOptions.excludedExts`, Windows signing (`win.signtoolOptions` / `win.azureSignOptions` → `win.sign`, `signExecutable` / `signAndEditExecutable`), `electronDownload` → `electronGet`, `appImage.systemIntegration`, GitHub `vPrefixedTagName` → `tagNamePrefix`, `snap` → `snapcraft`, `helper-bundle-id`, `squirrelWindows.noMsi`, `null` `toolsets.*` values and the retired `toolsets.appimage` pin `"1.0.2"`, and root-level `directories`. JS/TS configs are rewritten with a comment-preserving codemod; TOML is printed as manual steps. `nsis.customNsisBinary.debugLogging` moves to `nsis.installerDebugLogging`; `squirrelWindows.customSquirrelVendorDir` and a custom NSIS bundle in `nsis.customNsisBinary` / `customNsisResources` cannot be rewritten and are reported with a warning.

### Breaking changes at a glance

| Change | Auto-migrated | Action required |
|--------|:---:|----------------|
| **Node.js >=22.12.0 required** | — | Update runtime and CI |
| All packages are native ESM | — | None for the build tools — CJS `require()` still works on Node >=22.12; electron-updater 7 in the app: see [electron-updater 7 is an ES module](https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-esm) |
| Only the package root is exported | — | Replace `<package>/out/…` imports with imports from the package root |
| `electronCompile` removed | ✓ | Remove from config; migrate to a modern bundler |
| `framework`, `nodeVersion`, `launchUiVersion` removed | ✓ | Removed automatically (Electron is the only framework) |
| Native-module options grouped under `nativeModules` | ✓ | `nativeRebuilder` → `rebuildMode`; `npmSkipBuildFromSource` → `buildDependenciesFromSource` |
| Legacy `asar-unpack` / `asar.unpack*` keys consolidated | ✓ | All ASAR config moved under `asar` object: `asar.unpack`, `asar.disableSanityCheck`, `asar.disableIntegrity` |
| macOS signing fields consolidated under `mac.sign` | ✓ | `identity`, `entitlements`, `hardenedRuntime`, `type`, etc. → `mac.sign.*`; `signIgnore` → `sign.ignore` (also `mas`/`masDev`) |
| `mac.universal` consolidation | ✓ | `mergeASARs`, `singleArchFiles`, `x64ArchFiles` → `mac.universal.*` |
| `files` / `extraResources` / `extraFiles` nested under `fileOptions` | ✓ | `files` → `fileOptions.files`, etc., at the root and per platform |
| `electronDownload` → `electronGet` | ✓ | Renamed; `mirror` → `mirrorOptions.mirror`, `isVerifyChecksum` → `unsafelyDisableChecksums` |
| `appImage.systemIntegration` removed | ✓ | Removed automatically |
| `GithubOptions.vPrefixedTagName` removed | ✓ | Replaced by `tagNamePrefix` |
| Windows signing unified under `win.sign` | ✓ | `win.signtoolOptions` / `win.azureSignOptions` → `win.sign: { type, … }` (Azure extra keys → `additionalMetadata`); `win.signExecutable: false` → `win.sign: false` |
| `snap` config key removed | ✓ | Restructured to `snapcraft` with an explicit `base` |
| `build.helper-bundle-id` removed | ✓ | Moved to `mac.helperBundleId` |
| `squirrelWindows.noMsi` removed | ✓ | Replaced by `msi` (inverted) |
| Root-level `directories` removed | ✓ | Moved under `build.directories` |
| `squirrelWindows.customSquirrelVendorDir` removed | — | Supply a custom bundle via `toolsets.squirrel` (different layout; `migrate-schema` warns) |
| `nsis.customNsisBinary` / `customNsisResources` removed | partial | `debugLogging` → `nsis.installerDebugLogging` (needs a log-enabled NSIS: the default `toolsets.nsis` (`2.0.4`) then downloads its `NSIS_CONFIG_LOG=yes` bundle; a custom bundle must be log-enabled itself). Supply a custom NSIS bundle via `toolsets.nsis` (the v26 base64 SHA-512 checksum keeps working; see [custom toolset checksums](https://www.electron.build/docs/toolsets#custom-toolset-checksum)); the bundle must contain the NSIS plugins (`migrate-schema` warns, cannot convert it) |
| Implicit `--publish` removed | — | Pass `--publish` explicitly |
| `--em.build` / `--em.directories` CLI flags removed | — | Use `-c` / `-c.directories` |
| `PackagerOptions.devMetadata` / `extraMetadata` removed | — | Use `config` / `config.extraMetadata` |
| Toolset env-var overrides removed | — | `APPIMAGE_TOOLS_PATH`, `ELECTRON_BUILDER_NSIS_DIR`, etc. → `toolsets.X: { url, checksum }` (`ToolsetCustom`); `USE_SYSTEM_WINE` → drop it (host Wine is the default) |
| Toolset defaults resolve to `"latest"` (newest bundle) | — | No action; pin `winCodeSign`, `nsis`, `appimage`, `wine` or `wix` to `"0.0.0"` for a legacy bundle. `wine` is the host install: a macOS build needs Wine for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing. `winCodeSign`→1.3.3, `appimage`→1.2.1 |
| `autoUpdater.crossOriginHeaders` required (electron-updater 7) | — | Set it before the first update check, e.g. `() => []`; otherwise every check fails with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` |
| Default `electronUpdaterCompatibility` is `>=7` | — | Upgrade the app's electron-updater to 7, or set `">=6"` |
| Update manifests are signed when publishing | — | `electron-builder create-update-key` + `ELECTRON_BUILDER_UPDATE_SIGN_KEY` in every publishing pipeline, or `updateManifest: false` |
| A Windows build that writes `app-update.yml` needs a `publisherName` | — | Sign it, set `win.sign.publisherName`, or `win.verifyUpdateCodeSignature: false` |
| electron-updater 7 needs an app built with v27 | — | Upgrade electron-builder first (`electronUpdaterCompatibility: ">=6"` keeps electron-updater 6) or in the same release as electron-updater 7; an app built with v26 that ships electron-updater 7 rejects every Windows NSIS update when its `app-update.yml` has no `publisherName` in distinguished name form — see [Compatibility](https://www.electron.build/docs/features/auto-update#electron-updater-7-needs-electron-builder-27) |
| Other runtime defaults and electron-updater API changes | — | Entitlements, DMG APFS, missing-dependency errors, `quitAndInstall` / `autoInstallEvent` / `downloadUpdate()`, … — see the [breaking changes](https://www.electron.build/docs/migration/v27-breaking-changes#breaking-changes-at-a-glance) |
| `electron-forge-maker-*` are now ESM | — | None — same API, same `export default` shape |

### 1. Update Node.js

```bash
# nvm
nvm install 22 && nvm use 22

# fnm
fnm install 22 && fnm use 22
```

GitHub Actions:
```yaml
- uses: actions/setup-node@v4
  with:
    node-version: '22'
```

### 2. ESM/CJS — no code changes needed on Node >=22.12

```js
// CJS — still works
const { build } = require("electron-builder")

// ESM — now the preferred style
import { build } from "electron-builder"
```

Default imports are the exception: electron-builder, app-builder-lib, builder-util, builder-util-runtime, dmg-builder and electron-publish have named exports only, so `import electronBuilder from "electron-builder"` fails in an ES module — import the names. The same holds for electron-updater 7 in the app ([named exports only](https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-named-exports-only)), and an unbundled CommonJS main process needs Electron 34.5 or later to `require()` it ([electron-updater 7 is an ES module](https://www.electron.build/docs/migration/v27-runtime-changes#electron-updater-esm)).

### 3. Remove `electronCompile` from build config (if present)

```json5
{
  "build": {
    "electronCompile": true  // ← remove this line
  }
}
```

Migrate to [electron-vite](https://electron-vite.org/), [esbuild](https://esbuild.github.io/), or [webpack](https://webpack.electron.build/).

### Full migration details

See the full **[breaking changes reference](https://www.electron.build/docs/migration/v27-breaking-changes)** and the step-by-step **[migration walkthrough](https://www.electron.build/docs/migration/v26-to-v27)**.
