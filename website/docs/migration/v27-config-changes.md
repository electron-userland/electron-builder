---
title: "v27 Config Changes"
sidebar_label: "Config"
---

# v27 Config Changes

Changes you fix by editing your electron-builder configuration. Part of the [v27 Breaking Changes](./v27-breaking-changes.md) reference.

:::tip[Run the automated migrator first]
```bash
electron-builder migrate-schema            # apply changes in place
electron-builder migrate-schema --dry-run  # preview only
```
It rewrites every change marked **Auto ✓** below. See the [walkthrough](./v26-to-v27.md#step-1-run-the-automated-migrator) for flags and serialization caveats.
:::

**How you'll find out:** a config that sets any removed or moved key here **fails the build** with one error that lists each key, its replacement where it has one and a link to its section. Exceptions:

- Flat `files` / `extraResources` / `extraFiles` keys only **warn**; they are applied as their [`fileOptions`](#file-options-fileoptions) counterparts.
- A GitHub [`tagNamePrefix: ""`](#githuboptions-gitlaboptions-vprefixedtagname) is honored and tags releases `<version>`. It does not fail the build: publishing warns once when the CI tag is `v<version>`, or when the repository's releases have `v`-prefixed tags and none has a bare version tag, and `migrate-schema` prints an advisory.
- A `null` toolset entry, such as `toolsets.wine: null`, and the retired `toolsets.appimage` pin `"1.0.2"` fail [schema validation](#toolsets-null-rejected) with a generic message, not the combined error.

## At a glance {#at-a-glance}

| Change | Auto | Action required |
|--------|:---:|----------------|
| [`electronCompile` removed](#electroncompile) | ✓ | Remove from config; migrate off `electron-compile` |
| [`framework` / `nodeVersion` / `launchUiVersion` removed](#framework-nodeversion-launchuiversion) | ✓ | Removed automatically (Electron is the only framework) |
| [`disableDefaultIgnoredFiles` removed](#disabledefaultignoredfiles) | ✓ | Removed automatically; re-include specific files via a `fileOptions.files` glob (e.g. `**/*.obj`) |
| [Root-level `directories` in `package.json`](#root-level-directories-in-packagejson) | ✓ | Move under `build.directories`. electron-builder 26 rejected it too, except in the development `package.json` of a two-package.json project, where it ignored it |
| [`linux.syncDesktopName` removed](#linuxsyncdesktopname-always-synced) | ✓ | Removed automatically. Where `package.json` sets a `desktopName` that differs from `executableName`, the installed `.desktop` file is named after `desktopName`, also when the flag was unset (electron-builder 26 did so only with `syncDesktopName: true`, which was off by default). The build warns once with both names |
| [`GithubOptions.vPrefixedTagName` removed](#githuboptions-gitlaboptions-vprefixedtagname) | ✓ | Use `tagNamePrefix`; an empty `tagNamePrefix: ""` is honored (electron-builder 26 ignored it) |
| [`GitlabOptions.vPrefixedTagName` retained](#githuboptions-gitlaboptions-vprefixedtagname) | — | None — it works as in electron-builder 26; the migrator leaves GitLab entries untouched |
| [Keys electron-builder 26 already rejected](#keys-electron-builder-26-already-rejected) | ✓ | `appImage.systemIntegration`, `npmSkipBuildFromSource`, `helper-bundle-id`, `squirrelWindows.noMsi`, `asar-unpack`, `asar-unpack-dir` and `asar.unpackDir` fail the build, naming their replacement where they have one; `migrate-schema` rewrites them. A root-level [`devMetadata`](./v27-developer-changes.md#devmetadata-extrametadata-programmatic-packageroptions) fails the build too, and `migrate-schema` does not rewrite it: move its options to the configuration root |
| [`squirrelWindows.customSquirrelVendorDir` removed](#squirrelwindowscustomsquirrelvendordir) | — | Supply a custom Squirrel bundle via `toolsets.squirrel` (a `ToolsetCustom` object); `migrate-schema` warns but cannot rewrite it (different bundle layout) |
| [`.customNsisBinary` / `.customNsisResources` removed](#customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis) | partial | Available on `nsis`, `nsisWeb` and `portable` in electron-builder 26; combined and moved to a [NSIS Toolset Bundle](../toolsets.md#custom-nsis-bundle-layout) configured under `toolsets.nsis`. **Manual action required** - [a complete migration guide is available](./v26-to-v27.md#step-4-custom-nsis-migration-guide). A config that sets the removed keys fails the build with a message naming the replacement (`migrate-schema` warns and cannot convert it). |
| [`toolsets.*: null` rejected; `appimage` `"1.0.2"` retired](#toolsets-null-rejected) | ✓ | `null` entries are removed (unset = `"latest"`: the newest bundle, or the host Wine for `wine`; pin `"0.0.0"` for the bundle electron-builder 26 used); `"1.0.2"` becomes `"1.0.3"` |
| [Native-module options grouped under `nativeModules`](#native-module-options-nativemodules) | ✓ | `nativeRebuilder` → `rebuildMode`; the `"legacy"` rebuilder is removed (dropped with a warning) |
| [ASAR options consolidated under `asar`](#asar-options-asar) | ✓ | `asarUnpack` → `asar.unpack`, etc., including platform-level `mac.asarUnpack` → `mac.asar.unpack` (`asar: true` is valid, just redundant) |
| [`files` / `extraResources` / `extraFiles` nested under `fileOptions`](#file-options-fileoptions) | ✓ | `files` → `fileOptions.files`, etc., at the root and per platform (`mac.extraResources` → `mac.fileOptions.extraResources`) |
| [`includePdb` replaced by `fileOptions.excludedExts`](#includepdb-fileoptionsexcludedexts) | ✓ | `pdb` is one of the default `excludedExts` (electron-builder 26 also excluded `.pdb` unless `includePdb: true`); `includePdb: true` → `fileOptions.excludedExts: ["default", "!pdb"]`, `includePdb: false` → `["default"]` (the default, written out so that it keeps overriding an `includePdb: true` of another config layer) |
| [macOS signing consolidated under `mac.sign`](#macos-signing-macsign) | ✓ | `identity`/`entitlements`/`hardenedRuntime`/… → `mac.sign.*`; `signIgnore` → `sign.ignore` |
| [`mac.universal` options consolidated](#macuniversal) | ✓ | `mergeASARs`/`singleArchFiles`/`x64ArchFiles` → `mac.universal.*` |
| [Windows signing unified under `win.sign`](#windows-signing-winsign) | ✓ | Discriminated union `type: "signtool" \| "hsm" \| "pkcs11" \| "azure"` |
| [`win.signExecutable` / `win.signAndEditExecutable` removed](#winsignexecutable-winsignandeditexecutable-removed) | ✓ | `false` → `win.sign: false`; resource editing always runs. For `signAndEditExecutable: false`, `win.sign: false` also turns off the installer signing that electron-builder 26 kept |
| [Custom Windows signing hook moved to `win.sign.sign`](#custom-windows-signing-hooks-move-to-winsignsign) | ✓ | `win.signtoolOptions.sign` moves with the rest of `signtoolOptions` to `win.sign.sign` |
| [`electronDownload` → `electronGet`](#electrondownload-electronget) | ✓ | Reshaped to `@electron/get` options; some legacy fields dropped (warned) |
| [`snap` config key removed](#snap-snapcraft) | ✓ | Restructured to `snapcraft` with an explicit `base` |

---

## Removed configuration options

### `electronCompile` {#electroncompile}

The `electronCompile` configuration option has been **removed**. `electron-compile` is an unmaintained library with no releases since 2019.

```json5
{ "build": { "electronCompile": true } }  // ← delete this line
```

If your project relies on `electron-compile` for source compilation, migrate to a modern build tool before upgrading:

- **[electron-vite](https://electron-vite.org/)** — recommended; fast, first-class ESM and Electron integration
- **[esbuild](https://esbuild.github.io/)** — extremely fast, minimal configuration
- **[webpack](https://webpack.electron.build/)** — mature, widely used

### `framework` / `nodeVersion` / `launchUiVersion` {#framework-nodeversion-launchuiversion}

These three fields are removed. Only Electron is supported as a target framework — `proton`/`proton-native` and `libui` support has been removed (see [Removed exports](./v27-developer-changes.md#removed-exports)).

```json5
{
  "build": {
    "framework": "electron",    // ← delete; "electron" was and remains the default
    "nodeVersion": "current",   // ← delete; no effect
    "launchUiVersion": "0.1.0"  // ← delete; no effect
  }
}
```

### `disableDefaultIgnoredFiles` {#disabledefaultignoredfiles}

The `disableDefaultIgnoredFiles` option is **removed**, at the root and in `mac`, `mas`, `masDev`, `win` and `linux`. To include a file that is excluded by default (for example a Wavefront `.obj` 3D model, or any other default-excluded extension/name), add an explicit `fileOptions.files` glob that targets it — an explicit include overrides the matching default exclusion:

```json5
{
  "build": {
    "disableDefaultIgnoredFiles": true,  // ← delete this line
    "fileOptions": {
      "files": [
        "**/*",
        "**/*.obj"  // ← add a glob for the default-excluded files you want to keep
      ]
    }
  }
}
```

Broad patterns such as `**/*` keep the defaults. A pattern that names an excluded extension includes only the files it matches: `**/*.obj` includes every `.obj` file outside `node_modules` and the build resources and output directories, `models/teapot.obj` only that file. A pattern with a default-excluded name as a path segment (e.g. `**/.github/**`) opts that name back in.

This applies to every configuration: a `files` pattern that names a default-excluded extension or name, such as `types/**/*.d.ts`, `**/*.{node,a}`, `yarn.lock` or `.github/**`, ships the files it matches, and the build warns that `files` re-includes files excluded by default. electron-builder 26 excluded them whatever `files` said. To keep them out, remove the pattern or add a negation after it.

### Root-level `directories` in `package.json` {#root-level-directories-in-packagejson}

electron-builder 26 rejected `directories` at the root of a single `package.json` and ignored it at the root of the development `package.json` of a two-package.json project; electron-builder 27 rejects it at the root of the development `package.json`. Move it under the `build` key. `migrate-schema` moves it when your configuration is the `build` key of that `package.json` and sets no `directories` of its own; otherwise move it into your configuration by hand.

```json
{ "name": "my-app", "directories": { "output": "dist" } }              // Before
{ "name": "my-app", "build": { "directories": { "output": "dist" } } } // After
```

### `linux.syncDesktopName` (always synced) {#linuxsyncdesktopname-always-synced}

The `linux.syncDesktopName` flag is removed. The behaviour it gated is **always on**: the installed `.desktop` filename is derived from the `desktopName` field in `package.json` — installed as `${desktopName}.desktop`, with any trailing `.desktop` in the value stripped first — falling back to `executableName` (for snap, the snap name) only when `desktopName` is absent.

```json5
// Before (v26) — opt-in
{ "build": { "linux": { "syncDesktopName": true } } }  // ← delete this line
```

`migrate-schema` removes the flag. The rename reaches every project whose `package.json` sets a `desktopName` that differs from `executableName` (for snap, from the snap name) and that did not set `syncDesktopName: true`. deb, rpm and the other fpm targets, AppImage and snap install `${desktopName}.desktop`, where electron-builder 26 installed `${executableName}.desktop` (`<snap name>.desktop` for snap). The build warns once, naming both files. Update packaging, AppArmor or MIME tooling that names the old file. For `syncDesktopName: false`, `migrate-schema` warns too.

**Why this changed:** Electron derives its `app_id` / `WM_CLASS` from `desktopName`, and desktop environments match a running window to its launcher entry by comparing `WM_CLASS` against the installed `.desktop` filename. When the two diverged — which is exactly what happened with `syncDesktopName: false` (the v26 default) whenever a `desktopName` was set — GNOME, KDE, and others failed to associate the window with its launcher, breaking taskbar grouping, dock icons, and launcher highlighting (see [#9103](https://github.com/electron-userland/electron-builder/issues/9103)). Removing the flag removes a way to break window association, not functionality. Path-traversal/NUL validation on the resulting filename is unchanged.

### `GithubOptions` / `GitlabOptions` `vPrefixedTagName` {#githuboptions-gitlaboptions-vprefixedtagname}

The `vPrefixedTagName` boolean on `GithubOptions` is removed. Use `tagNamePrefix` to control the tag prefix.

```json5
{ "publish": { "provider": "github", "vPrefixedTagName": false } }   // Before
{ "publish": { "provider": "github", "tagNamePrefix": "" } }         // After (empty string = no prefix)
```

To keep the default `v` prefix, simply remove `vPrefixedTagName` — `tagNamePrefix` defaults to `"v"`.

**An empty `tagNamePrefix` is honored.** v26 ignored `tagNamePrefix: ""` and tagged `v1.2.3` (unless `vPrefixedTagName: false`); v27 uses it as-is and tags `1.2.3`. `migrate-schema` leaves a GitHub `tagNamePrefix: ""` as it is, because it cannot tell one that v26 ignored from one set for v27 or written for `vPrefixedTagName: false`, and prints an advisory: to keep `v`-prefixed tags, set `tagNamePrefix: "v"`. A non-empty `tagNamePrefix` always won in v26 and is kept. The migrator applies to GitHub publish entries anywhere in the config (root, `mac`/`win`/`linux`, target sections such as `nsis.publish`, and `snapcraft.<base>.publish`).

Publishing to GitHub with `tagNamePrefix: ""` warns once, with a link to this section, when the CI tag is `v<version>`, or when the repository has releases tagged `v<version>` and none tagged with a bare version. A release or draft tagged `v<version>` is not reused.

:::note[GitlabOptions.vPrefixedTagName is not removed]
Only the **GitHub** field is removed. On **GitLab**, `vPrefixedTagName` is part of the type, the schema and the runtime, and controls the tag prefix (`vPrefixedTagName: false` → `1.2.3`; omit it → `v1.2.3`). It has no `tagNamePrefix` equivalent, so `migrate-schema` leaves GitLab publish entries untouched. No action is required.
:::

### Keys electron-builder 26 already rejected {#keys-electron-builder-26-already-rejected}

electron-builder 26 rejected these keys as well, so a configuration that electron-builder 26 built has none of them. A configuration that sets one fails the build with a message naming its replacement where it has one, and `migrate-schema` rewrites them. The hyphenated `asar-unpack` / `asar-unpack-dir` keys and `asar.unpackDir` belong here too: see [ASAR options → `asar`](#asar-options-asar).

#### `appImage.systemIntegration` {#appimagesystemintegration}

Desktop integration is handled by [AppImageLauncher](https://github.com/TheAssassin/AppImageLauncher). `migrate-schema` removes the key.

#### `npmSkipBuildFromSource` {#npmskipbuildfromsource}

Use `buildDependenciesFromSource` (under [`nativeModules`](#native-module-options-nativemodules)). It is the logical inverse:

```json5
// Before (electron-builder 26 rejected it too)
{ "npmSkipBuildFromSource": true }
// After
{ "nativeModules": { "buildDependenciesFromSource": false } }
```

#### `build.helper-bundle-id` {#buildhelper-bundle-id}

The hyphenated root-level `helper-bundle-id` is `mac.helperBundleId`.

```json5
{ "build": { "helper-bundle-id": "com.example.helper" } }            // Before
{ "build": { "mac": { "helperBundleId": "com.example.helper" } } }   // After
```

#### `squirrelWindows.noMsi` {#squirrelwindowsnomsi}

The `noMsi` boolean is the inverse of `msi`.

```json5
{ "build": { "squirrelWindows": { "noMsi": true } } }   // Before
{ "build": { "squirrelWindows": { "msi": false } } }    // After
```

---

## Replaced by toolsets {#replaced-by-toolsets}

### `squirrelWindows.customSquirrelVendorDir` {#squirrelwindowscustomsquirrelvendordir}

Removed. electron-builder 27 inlines the Squirrel.Windows installer logic and has no `electron-winstaller` npm dependency (or its vendored binaries); the Squirrel vendor toolset is fetched from the maintained `squirrel.windows` electron-builder-binaries bundle. To pin a version or supply a custom/local bundle — for example an air-gapped mirror — use the standard `toolsets.squirrel` setting, the same way you would pin `toolsets.nsis` or `toolsets.winCodeSign`.

The shape and behaviour differ, so this is not a 1-to-1 rename:

- The old `customSquirrelVendorDir` pointed at a directory **whose contents were the vendor files** (`Squirrel.exe`, `nuget.exe`, …) and was copied verbatim, bypassing all provisioning.
- `toolsets.squirrel` accepts a version pin (`"1.1.1"`, `"1.2.1"` / `"latest"`) **or** a `ToolsetCustom` object whose `url` points at a bundle that **contains an `electron-winstaller/vendor/` subtree**. The bundle goes through normal provisioning: on every platform `rcedit.exe` is supplied from the `winCodeSign` toolset (it runs under Wine on non-Windows hosts), and for `msi: true` the shared WiX toolset is merged in.

```json5
// Before (removed):
{ "squirrelWindows": { "customSquirrelVendorDir": "./my-vendor" } }
// After: a custom toolset bundle whose electron-winstaller/vendor/ holds the binaries.
// A bare file:// directory is used as-is (no checksum); a remote/archive url needs a checksum.
{ "toolsets": { "squirrel": { "url": "file:///abs/path/to/squirrel-toolset" } } }
```

`migrate-schema` cannot rewrite this key (the bundle layout differs), so it warns and leaves it in place; the next build then fails with a message pointing at `toolsets.squirrel`. Remove the key to use the default bundle, or point `toolsets.squirrel` at a bundle with the layout above.

For a fully offline build, seed the `squirrel.windows@<version>` archive (plus `winCodeSign` and, for MSI, the WiX bundle) in the toolset cache or point `toolsets.squirrel` at a local bundle — see [Offline / Air-Gapped Builds](../tutorials/offline-air-gapped-builds.md). Nothing is downloaded outside the checksummed toolset bundles.

### customNsisBinary and customNsisResources replaced by `toolsets.nsis` {#customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis}

Removed (`.customNsisBinary` / `customNsisResources`), on `nsis`, `nsisWeb` and `portable` configs, together with the exported `CustomNsisBinary` type.

[`toolsets.nsis`](../toolsets.md#custom-nsis-bundle-layout) replaces both keys with one bundle that carries makensis, the plugins and `elevate.exe` (not a rename). A config that sets either key fails the build with a message naming the replacement.

In general, the NSIS resources/binary are married quite closely and in nuanced ways - the new unified structure gives easy access to both in the same place and simplifies build-flow.

See [Custom NSIS Migration Guide](./v26-to-v27.md#step-4-custom-nsis-migration-guide) & [NSIS toolset documentation](../toolsets.md#custom-nsis-bundle-layout) for more details.

- **A Custom NSIS Binary** Custom compiled NSIS binaries are practical to facilitate builds with unique requirements (like bypassing the 2 GiB limit on installer.exe generation). A custom NSIS binary can also be used to adjust to the appearance of the installer in a variety of ways through the many images that get baked into it. If you used `.customNsisBinary` in electron-builder 26, provide that binary through a `toolsets.nsis` bundle.
- **Custom NSIS Resources** Custom NSIS resources are required to expose any additional 3rd party plugins that may be needed in custom `.nsh` scripts. If you used `.customNsisResources` in electron-builder 26, provide those resources through a `toolsets.nsis` bundle.
- **`customNsisBinary.debugLogging`** moves to `nsis.installerDebugLogging` (or `nsisWeb.installerDebugLogging`). It never had an effect on `portable`, which has no equivalent.



```json5
// Before (v26):
// Custom NSIS artifacts provided via 2 separate bundles
{
  "nsis": {
    "customNsisBinary": {
      "url": "https://example.com/my-nsis-executable.7z",
      "checksum": "<checksum>",
      "version": "3.10",
      "debugLogging": true
    },
    "customNsisResources": {
      "url": "https://example.com/my-nsis-resources.7z",
      "checksum": "<checksum>",
      "version": "3.4.1"
    }
  }
}
// After:
// Custom NSIS artifacts provided by a unified toolset
// Note: debug logging is set on nsis, not in toolsets.nsis
{
  "toolsets": {
    "nsis": {
      "url": "https://example.com/my-nsis.7z",
      "checksum": "<checksum>",
      "version": "3.10"
    }
  },
  "nsis": { "installerDebugLogging": true }
}
```

As with `customNsisBinary` in electron-builder 26, you supply your own archive with a `url`, `checksum` and `version`, but one bundle holds both the binary and the resources, which electron-builder 26 took as two (`customNsisBinary` and `customNsisResources`).

The `url` field also accepts a `file://` path. A `file://` path to an unpacked bundle directory needs no checksum and is used as-is with no caching; a `file://` path to an archive needs a `checksum`.

- `https://` — downloaded and cached locally; the archive is extracted before use.
- `file:///absolute/path` — an absolute local path: a directory is used as-is, and an archive is checksum-verified and extracted. A relative `file://` path fails the build.

**`installerDebugLogging` needs a log-enabled NSIS**, that is `makensis` and its stubs compiled with `NSIS_CONFIG_LOG=yes`; any other `makensis` rejects the `LogSet` it emits. From `toolsets.nsis` `"2.0.4"` (the default) on, electron-builder downloads the log-enabled variant of the bundle (`nsis-bundle-3.13-log.tar.gz`) when `installerDebugLogging` is on, so the option works without a custom bundle. The older pinned bundles (`"0.0.0"`, `"1.2.1"`) are not log-enabled, so the build fails with a configuration error when `installerDebugLogging` is set with one of them. A custom `toolsets.nsis` bundle must be log-enabled itself; when building on Linux or macOS, its `makensis` for that host must be log-enabled too.

`migrate-schema` moves `debugLogging` to `installerDebugLogging` (dropping it, with a warning, for `portable`) and removes a `customNsisBinary` that sets nothing else. It cannot convert a custom bundle, so it leaves a `customNsisBinary` with a `url` / `checksum` / `version`, and any `customNsisResources`, in place and warns; the build then fails with the message above until you move them.

### `toolsets.*: null` rejected; `appimage` `"1.0.2"` retired {#toolsets-null-rejected}

`null` is not a value of the bundled toolsets. `toolsets.appimage`, `archive`, `fpm`, `icons`, `nsis`, `sevenZip`, `squirrel`, `winCodeSign`, `wine` and `wix` take a `ToolsetCustom` object or a version string, and schema validation **rejects `null`**; `toolsets.executables`, which is not a bundle, accepts it. In electron-builder 26, `null` selected the legacy `"0.0.0"` bundle, or the host Wine for `wine` on Linux. `migrate-schema` removes `null` entries. An unset toolset resolves to `"latest"`: the newest bundle, or the host Wine (`"system"`) for `toolsets.wine`. Pin `"0.0.0"` to keep what electron-builder 26 used. The `appimage` `"1.0.2"` pin is not offered; `migrate-schema` rewrites it to `"1.0.3"`.

What `"latest"` resolves to for each toolset is covered under [Toolset defaults resolve to `"latest"`](./v27-build-changes.md#toolset-defaults-resolve-to-latest-newest-bundle).

### `toolsets.linuxToolsMac` replaced by `toolsets.archive` {#toolsetslinuxtoolsmac-replaced-by-toolsetsarchive}

A key of the v27 prereleases only: see [Upgrading from a v27 prerelease](./v27-breaking-changes.md#upgrading-from-a-v27-prerelease). The [`toolsets.archive`](../toolsets.md) toolset replaces the linux-tools-mac bundle on macOS and Linux, with `xz`, `lzip`, GNU `tar`/`ar`, `bsdtar` and `rpmbuild` (see [RPM builds use a bundled `rpmbuild`](./v27-build-changes.md#rpm-builds-use-a-bundled-rpmbuild)). Its versions and bundle layout differ, so this is not a rename: a config that sets `toolsets.linuxToolsMac` fails the build with a message naming `toolsets.archive`, and `migrate-schema` removes the key whatever its value, with a notice naming its replacement. Unset, `toolsets.archive` resolves to `"latest"`; set it to pin a version, to a custom bundle with the archive bundle's `bin/` layout, or to `"system"` to use the host's tools.

---

## Restructured configuration

### Native-module options → `nativeModules` {#native-module-options-nativemodules}

Four root-level configuration properties are moved into a new `nativeModules` sub-key, and `nativeRebuilder` is renamed to `rebuildMode`.

```json5
// Before (v26)
{ "build": { "buildDependenciesFromSource": true, "nodeGypRebuild": false, "npmRebuild": true, "nativeRebuilder": "parallel" } }

// After (v27)
{ "build": { "nativeModules": { "buildDependenciesFromSource": true, "nodeGypRebuild": false, "npmRebuild": true, "rebuildMode": "parallel" } } }
```

`npmArgs` is **not** affected — it controls the package-manager install phase and stays at the root level. [`npmSkipBuildFromSource`](#npmskipbuildfromsource), which electron-builder 26 rejected too, maps to its inverse, `nativeModules.buildDependenciesFromSource`, in `migrate-schema`.

The `"legacy"` value of `nativeRebuilder` (the old app-builder binary rebuilder) is **removed** — `rebuildMode` only accepts `"sequential"` or `"parallel"`, and native modules are always rebuilt with `@electron/rebuild`. `migrate-schema` drops a `"legacy"` value with a warning, so the default `"sequential"` mode applies.

`electron-builder install-app-deps` reads only `nativeModules.buildDependenciesFromSource` and `nativeModules.rebuildMode` and does not report the root-level keys: run `migrate-schema` after upgrading, also in a project that uses electron-builder only for `install-app-deps`.

<details>
<summary>Why move native-module options under <code>nativeModules</code>?</summary>

In v26, options like `buildDependenciesFromSource`, `nodeGypRebuild`, `npmRebuild`, and `nativeRebuilder` were scattered at the root of `Configuration` alongside unrelated properties. They were grouped under `nativeModules` for the same reason `directories` and `toolsets` are sub-keys: related options should be co-located. The rename `nativeRebuilder → rebuildMode` makes the field name consistent with other enum-style selectors.

</details>

### ASAR options → `asar` {#asar-options-asar}

All ASAR-related configuration is nested under a single `asar` key, typed `AsarOptions | boolean | null`; the flat root-level properties are removed.

| Removed key | Replacement |
|---|---|
| `asar-unpack`, `asar-unpack-dir`, `asar.unpackDir` ([electron-builder 26 rejected them too](#keys-electron-builder-26-already-rejected)) | `asar.unpack` |
| `asarUnpack` | `asar.unpack` |
| `disableSanityCheckAsar` | `asar.disableSanityCheck` |
| `disableAsarIntegrity` | `asar.disableIntegrity` |
| `asar: true` | *(valid — redundant, since absence means enabled)* |
| `mac.asarUnpack` / `win.asarUnpack` / `linux.asarUnpack` / `mas.asarUnpack` / `masDev.asarUnpack` | `<platform>.asar.unpack` |

```json5
// Before
{ "build": { "asarUnpack": ["**/*.node"], "disableSanityCheckAsar": true, "disableAsarIntegrity": true } }

// After
{
  "build": {
    "asar": {
      "unpack": ["**/*.node"],
      "disableSanityCheck": true,
      "disableIntegrity": true
    }
  }
}
```

When `asar: false`, the root-level sub-options have no effect and the migrator removes them.

**A platform-level `asar` replaces the root one.** In v26 the root `asarUnpack`, `disableSanityCheckAsar`, and `disableAsarIntegrity` applied to every platform, and a platform's own `asarUnpack` was *added* to the root patterns. In v27 all three live inside `asar`, and a platform-level `asar` (e.g. `mac.asar`) replaces the root `asar` object entirely. `migrate-schema` keeps the v26 result: a platform `asarUnpack` becomes `<platform>.asar.unpack` merged with the root patterns and options, and a platform that already overrides `asar` gets the former root-level values copied in. (For programmatic JS/TS configs, the codemod copies the root-level values into a platform `asar` that is `true` or an object literal. It leaves them in place with a warning when a platform that may set its own `asar` cannot take the copy: a platform section that is not an object literal, or in which a spread or computed key may set `asar` (e.g. `mac: macOptions` or `mac: { ...base }`), a platform `asar` that is not `true` or an object literal it can read, or unpack patterns to merge that are not all string or array literals, such as a shorthand root `asarUnpack` next to the `asarUnpack` of a platform that sets its own `asar`. A platform `asarUnpack` on a platform without its own `asar`, next to root-level ASAR options, or in a platform section where a spread or computed key may set `asar`, is left to you with a warning, and so is one next to a root `asar` object that sets `unpack`, `disableSanityCheck` or `disableIntegrity`, since the codemod cannot tell whether those came from the v26 root-level options.)

```json5
// Before (v26)
{ "asarUnpack": ["**/*.node"], "mac": { "asarUnpack": ["Resources/**"] } }
// After (v27)
{ "asar": { "unpack": ["**/*.node"] }, "mac": { "asar": { "unpack": ["**/*.node", "Resources/**"] } } }
```

<details>
<summary>Why consolidate ASAR options under <code>asar</code>?</summary>

In v26, `asarUnpack` lived alongside `asar`, and `disableSanityCheckAsar` / `disableAsarIntegrity` lived at the root of `Configuration`. This was confusing: `asarUnpack` is meaningless when `asar: false`, yet nothing in the type system expressed that relationship. Moving all options under a single `asar` key makes the dependency explicit. The `asar: true` sentinel is kept — it is redundant next to `{}`, but rejecting it would break working configs for no benefit, so `migrate-schema` removes a root `asar: true`, or replaces it with an `asar` object when it folds other ASAR keys in.

</details>

### `asar: true` (valid — no action needed) {#asar-true-still-valid--no-action-needed}

**`asar: true` is valid.** The type is `AsarOptions | boolean | null`, the schema accepts a boolean, and the runtime maps `true` to `{}`, so `asar: true` works as in electron-builder 26. It is redundant, because ASAR is enabled by default:

```json5
{ "build": { "asar": true } }  // Valid, but redundant
{ "build": { "asar": {} } }    // Equivalent; or omit the key entirely
```

`migrate-schema` removes the redundant root-level `true`, or replaces it with an `asar` object when it folds other ASAR keys in. The full ASAR restructuring is documented under [ASAR options → `asar`](#asar-options-asar).

### `files` / `extraResources` / `extraFiles` → `fileOptions` {#file-options-fileoptions}

The three options that choose which files are copied into the app are grouped under a `fileOptions` object, the same way `directories` groups the input and output directories. This applies at the configuration root and in every platform section (`mac`, `mas`, `masDev`, `win`, `linux`). `PlatformSpecificBuildOptions` has a `fileOptions?: FilesBuildOptions | null` property for them and does not extend `FilesBuildOptions`.

| Key | Location under `fileOptions` |
|---|---|
| `files` | `fileOptions.files` |
| `extraResources` | `fileOptions.extraResources` |
| `extraFiles` | `fileOptions.extraFiles` |
| `<platform>.files` / `.extraResources` / `.extraFiles` | `<platform>.fileOptions.files` / `.extraResources` / `.extraFiles` |

```json5
{
  "fileOptions": { "files": ["dist/**/*", "package.json"], "extraResources": [{ "from": "assets/bin", "to": "bin" }] },
  "mac": { "fileOptions": { "extraFiles": ["mac-only/**"] } }
}
```

Run `electron-builder migrate-schema` to move `files`, `extraResources` and `extraFiles` keys into `fileOptions`, at the root and per platform:

```bash
npx electron-builder migrate-schema
```

The values are glob strings and `FileSet` objects. A platform's lists are added to the root ones, and a `files` list from an `extends` parent is merged with the child's.

Unlike the other keys on this page, flat `files` / `extraResources` / `extraFiles` keys do not fail the build: they are applied as their `fileOptions` counterparts with a warning. Hooks and `build()` callers that read these keys from the loaded configuration are covered on the [Developer-only page](./v27-developer-changes.md#hooks-reading-file-options).

<details>
<summary>Flat keys, conflicts and other edge cases</summary>

**Keys set outside `fileOptions`.** The `Configuration` types and the JSON schema only have `fileOptions`, so a typed (TypeScript) config that sets `files`, `extraResources` or `extraFiles` directly on the configuration or a platform section does not compile. At runtime, such flat keys (from a config file, an `extends` parent, `-c.files=…` on the command line, or the `config` object passed to `build()`) are applied as their `fileOptions` counterparts before the configuration is validated, and the build logs one warning naming the keys found and where they belong.

**If a flat key and its `fileOptions` counterpart are both set on the same object**, `fileOptions` wins: the flat key is ignored and the build warns about the conflict. `migrate-schema` removes such a flat key with a warning, so move any patterns you need into `fileOptions` yourself. A flat key from another source is merged, not ignored: a CLI override such as `-c.files=…` is added to the config file's `fileOptions.files`, and a parent config's flat keys are merged with the child's `fileOptions`.

`fileOptions` must be an object. A list written directly under it (`"fileOptions": ["dist/**"]`) fails the build with a message showing the nested form.

`flatpak.files` (a list of `[source, destination]` pairs) is a separate Flatpak option and is not affected.

</details>

<details>
<summary>Why nest <code>files</code>, <code>extraResources</code> and <code>extraFiles</code> under <code>fileOptions</code>?</summary>

A `fileOptions` property, like `directories`, keeps the three file-copy lists together, not at the root of every configuration level next to dozens of unrelated options, gives them one place in the docs and in IntelliSense, and leaves room for more file-copy options without adding them to every configuration level. Because almost every configuration sets `files`, flat keys are applied with a warning, not rejected, unlike the other restructurings on this page, and reads of them from the loaded configuration are forwarded.

</details>

### `includePdb` → `fileOptions.excludedExts` {#includepdb-fileoptionsexcludedexts}

The root-level `includePdb` boolean is **removed**. v26 excluded a fixed list of file extensions from the packaged app, and `.pdb` (Program Database) symbol files were the only ones with a switch: they were excluded unless `includePdb` was `true`. In v27 `pdb` is one of the extensions excluded by default, and the boolean for one extension is replaced by a list for all of them: `fileOptions.excludedExts`, set at the configuration root or per platform (`mac`, `mas`, `masDev`, `win`, `linux`).

<details>
<summary>How <code>excludedExts</code> lists work</summary>

- `"default"` expands to the built-in list: `iml`, `hprof`, `orig`, `pyc`, `pyo`, `rbc`, `swp`, `csproj`, `sln`, `slnx`, `suo`, `xproj`, `cc`, `d.ts`, `mk`, `a`, `o`, `obj`, `forge-meta`, `pdb`.
- Any other entry adds that extension, e.g. `"map"`. Write it without a dot or glob (a leading `.` is ignored); an entry that is not a file extension fails the build.
- An entry starting with `!` removes that extension from the others listed, wherever it appears in the list: `["default", "!pdb"]` is every default except `pdb`. `"!default"` is rejected. A list of removals only, such as `["!pdb"]`, is rejected too: a list without `"default"` replaces the defaults, so it would exclude no extension at all. Write `["default", "!pdb"]`. A `"!ext"` in a list that does not otherwise list that extension (e.g. `["map", "!pdb"]`) has no effect and logs a warning.
- The list **replaces** the defaults; it is not merged with them: list `"default"` to extend them. `["map"]` excludes only `.map` files, `[]` excludes no extension, and `null` (or omitting the option) is `["default"]`.
- An invalid list (an entry that is not a file extension, `"!default"`, or removals only) fails the build when the configuration is validated, before anything is packed. This applies at the root and in every platform section, whichever targets the build packs: a typo in `masDev.fileOptions.excludedExts` also fails a Windows build. The error names the option, e.g. `masDev.fileOptions.excludedExts`.
- A single entry may be written as a string: `"excludedExts": "default"` is `["default"]`. This is how to set it on the command line: `-c.fileOptions.excludedExts=default`. For several entries, repeat the flag, e.g. `-c.fileOptions.excludedExts=default -c.fileOptions.excludedExts=!pdb` for `["default", "!pdb"]` (in an interactive bash or zsh, write the second one as `'-c.fileOptions.excludedExts=!pdb'`, single-quoted, so that `!pdb` is not expanded).
- A later list **replaces** an earlier one; it is not added to it (unlike the `files` lists), so a later list can drop an earlier `"!pdb"`. For the root and for each platform section, the last layer that sets the list wins: the `extends` parents in order (a parent after its own parents), then the configuration file, then the programmatic or `-c` configuration. For the `mas` and `mas-dev` targets, a `mas` list then replaces the `mac` one, and a `masDev` list (for `mas-dev`) replaces both. A platform's list then replaces the root one, whichever layer set either: a parent's `win.fileOptions.excludedExts` replaces the child's root list in Windows builds. A `null` value keeps the earlier list.
- The extensions are excluded from the app files and from the copied `node_modules`. A `fileOptions.files` pattern that names an excluded extension includes only the app files it matches: `**/*.pdb` every `.pdb` file outside `node_modules` and the build resources and output directories, `native/addon.pdb` only that file, as described under [`disableDefaultIgnoredFiles`](#disabledefaultignoredfiles).
- A `fileOptions.files` pattern that names `.pdb` files (e.g. `native/*.pdb` or `**/*.{node,pdb}`) includes the `.pdb` files it matches, also in a configuration that extends this one. In v26, `.pdb` files were excluded whatever `files` said unless `includePdb` was `true`. `migrate-schema` reports such patterns (as an advisory). To keep the `.pdb` files out, remove the pattern or add a negation after it, such as `!native/*.pdb`.

</details>

```json5
// Before (v26)
{ "build": { "includePdb": true } }
// After (v27) — the default extensions except pdb
{ "build": { "fileOptions": { "excludedExts": ["default", "!pdb"] } } }

// Before (v26) — the default, which also overrode an includePdb: true of another config layer (e.g. an extends parent)
{ "build": { "extends": "./base.json", "includePdb": false } }
// After (v27) — the default list, written out so that it keeps replacing that layer's ["default", "!pdb"]
{ "build": { "extends": "./base.json", "fileOptions": { "excludedExts": ["default"] } } }
```

```json5
{
  "fileOptions": { "excludedExts": ["default", "map"] },              // the defaults plus .map files
  "win": { "fileOptions": { "excludedExts": ["default", "!pdb"] } }   // Windows keeps .pdb files — and .map files, since this list replaces the root one
}
```

:::warning[Shipping symbol files]
`.pdb` files contain symbol names and the source paths of the build machine. Keep them (`["default", "!pdb"]`) only in internal builds or builds for a symbol server, or upload them to a symbol server and leave them out of the app.
:::

<details>
<summary>How <code>migrate-schema</code> rewrites <code>includePdb</code></summary>

`migrate-schema` rewrites `includePdb` in static and JS/TS configs, reading the value as v26 did: v26 accepted `"true"` and `1` as `true`, and `"false"`, `0` and `null` as `false`. `true` becomes `"fileOptions": { "excludedExts": ["default", "!pdb"] }`. `false` becomes `"fileOptions": { "excludedExts": ["default"] }`, with or without `extends`: this is the default, written out because in v26 an explicit `false` overrode an `includePdb: true` of another config layer (an `extends` parent, an earlier entry of an `extends` list, or the config file a programmatic or `-c` configuration is layered on), which a single file does not show; the written-out list keeps replacing that layer's `["default", "!pdb"]`. You can remove it when no other config layer keeps `.pdb` files. Next to a root `fileOptions.excludedExts`, which replaces the other layers' lists, `false` is removed. For `true`, when a platform section already sets its own `fileOptions.excludedExts` that excludes `.pdb` files (it lists `"default"` or `"pdb"`), `"!pdb"` is appended to that list too, because it replaces the root one; a root list gets `"!pdb"` the same way. A list that does not exclude `.pdb` files is left as it is, and so, in a JS/TS config, is a root list with an element the codemod cannot read (e.g. `[...base]`), which is reported. A value v26 rejected (e.g. `"yes"` or `2`) is left in place with a warning. In a JS/TS config, an `includePdb` whose value is not a literal (e.g. `includePdb: process.env.CI === "true"`) is left in place with a warning — rewrite it by hand — and for `includePdb: true`, a platform section the codemod cannot read (e.g. `win: sharedWin`) gets a warning: add `"!pdb"` to its `fileOptions.excludedExts` by hand if that list excludes `.pdb` files. A config that sets `includePdb` fails the build with a message naming `fileOptions.excludedExts`, and so does an `includePdb` passed with `-c`, which `migrate-schema` does not see, or in a `build()` config that `migrate-schema --config <script>` cannot read: remove it, or, where an `includePdb: false` overrides an `includePdb: true` of the configuration file or an `extends` parent, set `"fileOptions": { "excludedExts": ["default"] }` in its place (on the command line, `-c.fileOptions.excludedExts=default`).

</details>

### macOS signing → `mac.sign` {#macos-signing-macsign}

All macOS code-signing options live inside a single `sign` object on `mac` (and `mas` / `masDev`), mirroring the Windows `win.sign` grouping. `mac.sign` is typed as `CustomMacSign | ElectronSignOptions | string | null`, where `ElectronSignOptions` is a typed pass-through to [`@electron/osx-sign`](https://github.com/electron/osx-sign).

| Removed (`mac.*`) | Replacement (`mac.sign.*`) |
|---|---|
| `identity` | `sign.identity` |
| `entitlements` | `sign.entitlements` |
| `entitlementsInherit` | `sign.entitlementsInherit` |
| `entitlementsLoginHelper` | `sign.entitlementsLoginHelper` |
| `provisioningProfile` | `sign.provisioningProfile` |
| `type` | `sign.type` *(defaults to a value derived from the target: `mas-dev` builds default to `development`, everything else to `distribution`; an explicit value wins)* |
| `binaries` | `sign.binaries` |
| `requirements` | `sign.requirements` |
| `hardenedRuntime` | `sign.hardenedRuntime` |
| `gatekeeperAssess` | *(removed — `@electron/osx-sign` 2.x dropped the `spctl --assess` step; there is no `sign.gatekeeperAssess`)* |
| `strictVerify` | `sign.strictVerify` |
| `preAutoEntitlements` | `sign.preAutoEntitlements` |
| `timestamp` | `sign.timestamp` |
| `additionalArguments` | `sign.additionalArguments` |
| `signIgnore` | `sign.ignore` *(renamed to the `@electron/osx-sign` canonical name)* |

```json5
// Before
{ "mac": { "identity": "My Company (TEAMID)", "hardenedRuntime": true, "signIgnore": ["**/*.txt"] } }

// After
{ "mac": { "sign": { "identity": "My Company (TEAMID)", "hardenedRuntime": true, "ignore": ["**/*.txt"] } } }
```

To skip signing, use `mac.sign.identity: null` (or `mac.sign: null`); on the command line, `-c.mac.sign.identity=null`. The same structure applies to `mas` and `masDev`.

In v26, `mac.sign: null` meant "no custom signer" and the app was signed with the standard signer; in v27 it means "do not sign". `migrate-schema` removes a bare `sign: null` from `mac`/`mas`/`masDev` in the config it rewrites, except in a `mas` or `masDev` section that would inherit a custom signer (a `mas` section without a `sign` of its own inherits `mac.sign`, and `masDev` inherits `mas.sign`, or `mac.sign` when `mas` sets none): there it writes `sign: {}`, which signs that section with the standard signer, as the `null` did in v26. It does not name a file your config `extends` for a bare `sign: null`, because a v27 file can set it to skip signing. A build whose configuration has it skips signing with a warning that links here.

A few of these accepted `null` in v26 as "unset" but do not in v27 (`type`, `provisioningProfile`, `binaries`, `signIgnore`, `singleArchFiles`, `x64ArchFiles`); `migrate-schema` drops those `null`s and does not move them. `identity: null` is kept — it means "skip signing".

:::warning[Custom signing functions]
If you used `mac.sign` as a **custom signing function or module path** (`sign: "./customSign.js"`) together with sibling fields like `identity`, the two cannot be combined — `sign` is a single union. `migrate-schema` leaves your custom signer untouched and prints a warning so you can decide whether to keep the custom function or switch to an `ElectronSignOptions` object.

The same applies to the signing options of a `mas` or `masDev` section that inherits a custom signer: a `sign` object of its own replaces that signer for MAS builds, so `migrate-schema` leaves the options in place with a warning, and removes the `null`s that mean "unset". A section that sets `identity: null` is not signed by any signer, so its options move into its `sign`, except in a `mas` section through which a `masDev` that sets an `identity` other than `null` inherits the custom signer: that `mas` section keeps its options in place with the warning.
:::

<details>
<summary>Why consolidate macOS signing under <code>mac.sign</code>?</summary>

In v26, ~15 signing options were scattered across the root of `MacConfiguration` intermixed with unrelated packaging options. Grouping them under a single `sign` object makes the signing surface self-documenting and matches the Windows `win.sign` grouping. `sign` is a typed pass-through (`ElectronSignOptions`) to `@electron/osx-sign`, so upstream options are forwarded directly. Note that `ElectronSignOptions` is a closed type (`additionalProperties: false`): a field added by a newer `@electron/osx-sign` is rejected until electron-builder regenerates its schema, so it is a pass-through of the options that exist, not an open bag. `signIgnore` was renamed to `sign.ignore` to match the osx-sign canonical name. The same grouping rationale produced `mac.universal` (a pass-through to `@electron/universal`).

</details>

### `mac.universal` {#macuniversal}

The universal-build options move from `mac` root into a `universal` object (typed as `ElectronUniversalOptions`, a pass-through to [`@electron/universal`](https://github.com/electron/universal)). They have no effect unless the target arch is `universal`.

| Removed (`mac.*`) | Replacement (`mac.universal.*`) |
|---|---|
| `mergeASARs` | `universal.mergeASARs` |
| `singleArchFiles` | `universal.singleArchFiles` |
| `x64ArchFiles` | `universal.x64ArchFiles` |

```json5
{ "mac": { "mergeASARs": true, "singleArchFiles": "*.node" } }                       // Before
{ "mac": { "universal": { "mergeASARs": true, "singleArchFiles": "*.node" } } }      // After
```

### Windows signing → `win.sign` {#windows-signing-winsign}

In v26, Windows signing used two separate root-level keys (`signtoolOptions` and `azureSignOptions`). In v27, all Windows signing modes are expressed through a single `win.sign` key typed as a discriminated union:

```typescript
win.sign: { type: "signtool" | "hsm" | "pkcs11" | "azure", … } | false | null
```

`false` / `null` disables signing entirely. Unset means electron-builder discovers credentials from the environment (e.g. `WIN_CSC_LINK`).

**`win.signtoolOptions` → `win.sign: { type: "signtool", … }`** — all fields move verbatim; add `type: "signtool"`.

```json5
{ "win": { "signtoolOptions": { "certificateFile": "cert.pfx", "publisherName": "CN=ACME Inc" } } }              // Before
{ "win": { "sign": { "type": "signtool", "certificateFile": "cert.pfx", "publisherName": "CN=ACME Inc" } } }     // After
```

**`win.azureSignOptions` → `win.sign: { type: "azure", … }`** — fields move into `win.sign` with `type: "azure"`. The old index signature (`[k: string]: string | null | undefined`) that allowed arbitrary extra keys is replaced by an explicit `additionalMetadata` object of strings. `migrate-schema` both restructures the key and moves the extra keys into `additionalMetadata`: `true` or a number other than `0` as its string, which is how v26 passed it; one set to `null`, `false` or `0`, which v26 left out of the signing command, is removed.

```json5
// Before
{ "win": { "azureSignOptions": { "endpoint": "https://weu.codesigning.azure.net/", "certificateProfileName": "my-profile", "codeSigningAccountName": "my-account", "publisherName": "CN=My Company, O=My Company, C=US", "ExcludeCredentials": "ManagedIdentityCredential" } } }

// After
{ "win": { "sign": { "type": "azure", "endpoint": "https://weu.codesigning.azure.net/", "certificateProfileName": "my-profile", "codeSigningAccountName": "my-account", "publisherName": "CN=My Company, O=My Company, C=US", "additionalMetadata": { "ExcludeCredentials": "ManagedIdentityCredential" } } } }
```

`migrate-schema` removes a v26 `win.signtoolOptions: null` or `win.azureSignOptions: null` (`null` meant "not configured").

#### New signing modes (beta): `hsm` and `pkcs11`

v27 introduces two new signing modes in `win.sign`:

- **`type: "hsm"`** — Hardware Security Module via signtool `/csp /kc` (signtool on Windows; any `toolsets.winCodeSign` except a `"0.0.0"` pin, so the default works).
- **`type: "pkcs11"`** — PKCS#11 token via osslsigncode, on macOS and Linux hosts. On Windows hosts, and for AppX packages, use `type: "signtool"` or `type: "hsm"`: a macOS host signs AppX packages with signtool, in the Parallels Windows VM that builds them. On a macOS host, `type: "hsm"` signs only with a certificate from the VM's certificate store (`certificateSubjectName` or `certificateSha1`): with a `certificateFile`, the app's `.exe` files go to osslsigncode, which `hsm` does not support.

```json5
{
  "win": {
    "sign": {
      "type": "pkcs11",
      "pkcs11Module": "/usr/lib/x86_64-linux-gnu/opensc-pkcs11.so",
      "pkcs11KeyUri": "pkcs11:token=MyToken;object=MyKey;type=private",
      "certificateFile": "cert.pem"
    }
  },
  "toolsets": { "winCodeSign": "1.3.0" }
}
```

Both HSM and PKCS#11 are **beta** — the interfaces are stable but real-hardware test coverage is limited.

#### Custom Windows signing hooks move to `win.sign.sign`

In v26 the **custom signer hook** lived at `win.signtoolOptions.sign`. v27 reuses the `win.sign` key for the discriminated union, and the hook lives inside the signtool-family config, so it moves together with the rest of `signtoolOptions`:

```json5
{ "win": { "signtoolOptions": { "sign": "./customSign.js" } } }          // Before (v26)
{ "win": { "sign": { "type": "signtool", "sign": "./customSign.js" } } } // After (v27)
```

`migrate-schema` performs this move. (A top-level `win.sign: "./customSign.js"` is a pre-v26 shape that v26 already rejected; move it under `{ "type": "signtool", "sign": … }` by hand.)

A Windows build that writes `app-update.yml` with a hook needs `win.sign.publisherName` (or a publish-level `publisherName`), even with a certificate configured (the publisher name of a hook is never derived from a certificate), unless `win.verifyUpdateCodeSignature` is `false` — see [Windows `publisherName`](./v27-build-changes.md#windows-publishername-is-validated-against-the-signing-certificate).

#### `win.signExecutable` / `win.signAndEditExecutable` removed {#winsignexecutable-winsignandeditexecutable-removed}

| Removed | Replacement |
|---------|-------------|
| `win.signExecutable: false` | `win.sign: false` (disables signing; resource editing runs) |
| `win.signExecutable: true` | *(deleted — signing is enabled by default when credentials are available)* |
| `win.signAndEditExecutable: true` | *(deleted — resource editing always runs)* |
| `win.signAndEditExecutable: false` | `win.sign: false`, written by `migrate-schema`; it also turns off the installer signing that electron-builder 26 kept — see note below |

:::warning
In electron-builder 26, `win.signAndEditExecutable: false` skipped resource editing (icon, metadata) and the signing of the app's files; installers were signed. Resource editing always runs. `migrate-schema` writes `win.sign: false`, which signs nothing, and warns; to keep signing installers, set a `win.sign: { type: … }` object.
:::

`win.signExecutable: false` skipped all signing in electron-builder 26, so a `win.signtoolOptions` / `win.azureSignOptions` next to it never applied. `win.signAndEditExecutable: false` skipped resource editing and the signing of the app's files, but the NSIS installer and uninstaller, MSI and AppX packages were signed with those options or the `CSC_LINK` / `WIN_CSC_LINK` certificate. `migrate-schema` maps either flag to `win.sign: false` and removes those blocks (naming them in a warning, without printing their values), so nothing is signed. To sign, replace `win.sign: false` with a `win.sign: { type: … }` object, which also signs the app executable.

<details>
<summary>Why unify all Windows signing under <code>win.sign</code>?</summary>

In v26, Windows signing was split across two sibling root-level keys — `signtoolOptions` and `azureSignOptions` — with precedence rules that were easy to misconfigure (both present → Azure wins, silently). v27 replaces them with a single `win.sign` key typed as a discriminated union. This makes the active signing mode explicit, self-documenting in IntelliSense, and mirrors the macOS `mac.sign` shape so both platforms have the same mental model. The `win.sign: false` sentinel explicitly disables signing, distinguishing it from "not configured" (env-based discovery).

</details>

<details>
<summary>Why replace <code>[k: string]</code> in <code>WindowsAzureSigningConfiguration</code>?</summary>

The v27 Azure integration switches from PowerShell `Invoke-TrustedSigning` to `signtool.exe /dlib /dmdf`, which reads a `metadata.json` file. An explicit `additionalMetadata: Record<string, string>` field is cleaner than an index signature because it makes intent visible in IntelliSense and prevents accidental shadowing of the typed fields. The legacy PowerShell path remains available (triggered when `toolsets.winCodeSign` is pinned below `"1.3.0"`).

</details>

### `electronDownload` → `electronGet` {#electrondownload-electronget}

The `electronDownload` configuration key is renamed to `electronGet` and reshaped to match [`@electron/get`](https://github.com/electron/get)'s options directly (v27 upgrades to `@electron/get` v5, which downloads via `fetch`).

| Old `electronDownload.*` | New `electronGet.*` |
|---|---|
| `mirror` | `mirrorOptions.mirror` |
| `isVerifyChecksum: false` | `unsafelyDisableChecksums: true` |
| `cache` | *(no equivalent: electron-builder passes no cache root to `@electron/get`, which caches the Electron zip in its default cache root: `$XDG_CACHE_HOME/electron` or `~/.cache/electron` (Linux), `~/Library/Caches/electron` (macOS), `%LOCALAPPDATA%\electron\Cache` (Windows). Persist or seed that directory ([Cache layout](../tutorials/offline-air-gapped-builds.md#cache-layout)), or set `electronDist` to a directory that holds `electron-v<version>-<platform>-<arch>.zip`. `ELECTRON_BUILDER_CACHE` does not change it)* |
| `customDir`, `customFilename` | *(no config key: for a mirror whose paths differ from the default `v<version>/` layout, set the `ELECTRON_CUSTOM_DIR` / `ELECTRON_CUSTOM_FILENAME` environment variables, which `@electron/get` reads; for a custom Electron build, set `electronDist` to it)* |
| `force` | *(set `ELECTRON_DOWNLOAD_CACHE_MODE=2`; see [`ElectronGetOptions.force` removed](#electrongetoptionsforce-removed))* |
| `strictSSL`, `platform`, `arch`, `version` | *(no equivalent)* |

`migrate-schema` drops `cache`, `customDir`, `customFilename`, `force`, `strictSSL`, `platform`, `arch` and `version` with a warning.

```json5
{ "electronDownload": { "mirror": "https://my-mirror/" } }                  // Before
{ "electronGet": { "mirrorOptions": { "mirror": "https://my-mirror/" } } }  // After
```

<details>
<summary>Why rename <code>electronDownload</code> to <code>electronGet</code>?</summary>

electron-builder 27 uses `@electron/get` v5, which downloads via `fetch` (electron-builder 26: a `got`-based download) and takes a `mirrorOptions` object, not flat `mirror` / `customDir` fields. Renaming the config key to `electronGet` and typing it directly as the library's own options removes electron-builder's hand-maintained translation layer — what you set is what `@electron/get` receives. `electronGet` has no key for `customDir` and `customFilename` (`@electron/get` reads them from `ELECTRON_CUSTOM_DIR` / `ELECTRON_CUSTOM_FILENAME`), and `strictSSL` has no `fetch` equivalent; `migrate-schema` drops them with a warning. `cache` has no replacement: `@electron/get` caches the Electron zip in its default cache root, which `ELECTRON_BUILDER_CACHE` (electron-builder's toolset cache) does not change.

</details>

### `ElectronGetOptions.force` removed {#electrongetoptionsforce-removed}

`@electron/get` v5 has no `force` option (its cache mode covers it), so `ElectronGetOptions` has no `force`. To download Electron again, run the build with `ELECTRON_DOWNLOAD_CACHE_MODE=2`: the download skips the cached copy and replaces it. Alternatively, delete the Electron zip from `@electron/get`'s cache root (see [Cache layout](../tutorials/offline-air-gapped-builds.md#cache-layout)). `migrate-schema` drops `force` with a warning.

### `snap` → `snapcraft` {#snap-snapcraft}

The top-level `snap` configuration key is removed. Use `snapcraft` with an explicit `base` field and per-base options nested under a sub-key named after the base.

```json5
// Before
{ "build": { "snap": { "confinement": "strict", "stagePackages": ["libfoo"], "base": "core22" } } }

// After
{ "build": { "snapcraft": { "base": "core22", "core22": { "confinement": "strict", "stagePackages": ["libfoo"] } } } }
```

Supported `base` values: `"core18"`, `"core20"`, `"core22"`, `"core24"`, and `"custom"`. `migrate-schema` performs this restructuring; when the old config has no `base`, it assumes `"core20"` and warns so you can confirm. A `snap` with `base: "custom"`, which electron-builder 26 could not build, is moved to `snapcraft` unchanged: replace it with a [custom pass-through](../snap.md#custom-pass-through) `snapcraft.custom.yaml` by hand. `artifactName` and `publish` move to the `snapcraft` level, where the snap target reads them. When `snapcraft` is also set, `migrate-schema` removes `snap` without merging it, because v26 built from `snapcraft` and ignored `snap`. The `SnapOptions` export is also removed — see [Removed exports](./v27-developer-changes.md#removed-exports).

<details>
<summary>Why restructure <code>snap</code> into <code>snapcraft</code>?</summary>

The `snapcraft` shape makes the `base` explicit and nests per-base options under a base-named sub-key, so a single config can describe multiple bases unambiguously and core24 (which uses the snapcraft CLI directly) can coexist with legacy bases. `migrate-schema` automates the move but assumes `core20` when no base is present, because that is the v27 1-to-1 migration target — verify the assumption for your project.

</details>
