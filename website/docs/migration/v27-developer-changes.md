---
title: "v27 Developer-Only Changes"
sidebar_label: "Developer-Only"
---

# v27 Developer-Only Changes

Changes that only matter if you write code that plugs into electron-builder: build hooks, custom signing functions, the programmatic `build()` API, custom targets and plugins built on `app-builder-lib`, custom NSIS or Linux maintainer scripts, and TypeScript imports. A project with only a config file can skip this page. Part of the [v27 Breaking Changes](./v27-breaking-changes.md) reference.

**How you'll find out:** most of these surface as a **TypeScript error** or **fail the build**. Each entry starts with a **How you'll find out** line; the **Silent** ones are worth a manual check.

## At a glance {#at-a-glance}

| Change | Announced | Action required |
|--------|---|----------------|
| [All packages are native ESM](#native-esm-output) | TS error (CommonJS with `node16`) | None for named imports from the package root in the build tools; TypeScript in a CommonJS project: `"module": "nodenext"` (TypeScript 5.8 or later) or `"commonjs"`; deep imports: see [below](#deep-imports); default imports: see [Native ESM output](#native-esm-output); electron-updater in the app: see [Runtime](./v27-runtime-changes.md#electron-updater-esm) |
| [Only the package root is exported](#deep-imports) | Import error | Import from the package root instead of `<package>/out/…` |
| [`electron-forge-maker-*` are now ESM](#electron-forge-maker-plugins) | — | None — same API, same export shape |
| [`devMetadata` / `extraMetadata` in `PackagerOptions` removed](#devmetadata-extrametadata-programmatic-packageroptions) | Fails build | Use `config` / `config.extraMetadata` |
| [`PlatformPackager.info` & `platformSpecificBuildOptions` now `protected`](#programmatic-plugin-author-api-changes) | TS error | Plugin authors: hard break — `.info` no longer compiles externally; use the new pass-through getters |
| [Other `PlatformPackager` and `MacPackager` signatures](#other-platformpackager-and-macpackager-signatures) | TS error | Update code that calls or overrides `doSignAfterPack`, `applyCommonInfo`, `doSign` or `signMas`, or passes `normalizeNfd` to the `AppInfo` constructor |
| [Custom electron-updater subclasses](#custom-electron-updater-subclasses) | TS error; silent for a `doInstall` or `runCommandWithSudoIfNeeded` override | Subclasses of `NsisUpdater`, `DebUpdater`, `RpmUpdater`, `PacmanUpdater` or another updater: see [changed protected members](./v27-runtime-changes.md#updater-subclass-protected-members) on the Runtime page |
| [Renamed type exports (`ElectronDownloadOptions`, `WindowsAzureSigningConfiguration`, …)](#renamed-type-exports) | TS error | Import the new names — no compat aliases |
| [`SnapOptions`, `CustomNsisBinary`, `getUserDefinedCacheDir` and `resolveEnvToolsetPath` exports removed](#removed-exports) | TS error, import error | Type the `snapcraft` config with `SnapcraftOptions` (app-builder-lib) or `Configuration["snapcraft"]`; use `ToolsetCustom` for `toolsets.nsis`; read `process.env.ELECTRON_BUILDER_CACHE` |
| [builder-util-runtime: a cross-origin header policy per `HttpExecutor`](#builder-util-runtime-cross-origin-headers) | — | None: new, optional APIs. Pass a `CrossOriginHeaderPolicy` to an `HttpExecutor`'s constructor to choose the headers a redirect to another origin sends |
| [builder-util-runtime: a redirect to another origin sends only the headers that carry no credential](#builder-util-runtime-default-cross-origin-headers) | Warns / silent | Custom publishers: if a server on another origin needs one of your headers after a redirect, send the request to it yourself, or pass a `CrossOriginHeaderPolicy` |
| [Custom electron-updater providers return a URL from `feedBaseUrl`](#custom-provider-feed-base-url) | TS error, runtime error | Return the feed URL from `Provider.feedBaseUrl`; anything else, `null` included, fails the update check with `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED` |
| [Hooks reading `files` / `extraResources` / `extraFiles`](#hooks-reading-file-options) | Warns / fails | Read and write `fileOptions.files` / `.extraResources` / `.extraFiles` instead; assigning a flat key throws |
| [`afterSign` runs only when something was signed](#aftersign-runs-only-when-signed) | Warns, TS error | Move steps that must run in unsigned builds to `afterPack`; a `signApp` override returns a `SigningResult`; test a `signIf` result with `isSignResultSigned()` |
| [Programs started through builder-util or `packager.vm` get no credential variables](#child-processes-get-no-credential-variables) | Info log | Only for a hook or plugin that starts a program on Windows through builder-util's `exec` / `spawn` or `packager.vm` without an `env`, where the program reads a credential from the environment: pass `env: { ...process.env, … }` (builder-util's `exec` / `spawn`) or only the variables it needs (`packager.vm`'s `exec`) |
| [Linux maintainer-script EJS syntax removed](#linux-maintainer-script-ejs-template-syntax) | Fails build | Use `${var}` instead of `<%= var %>` |

---

## Module format (ESM) {#runtime-esm}

### Native ESM output {#native-esm-output}

**How you'll find out:** `require()` works on Node.js 22.12+; a CommonJS TypeScript project with `"module": "node16"` gets a TypeScript error (TS1479).

electron-builder packages now ship as native ES modules. On **Node >=22.12.0** both styles continue to work:

```js
// CJS require() — still works
const { build, Platform } = require("electron-builder")

// ESM import — now the preferred style
import { build, Platform } from "electron-builder"
```

If your project uses `"type": "module"` or ESM imports, no changes are needed. If it uses CJS on Node >=22.12, `require()` continues to work as before. The `build()` function signature is unchanged; a deep import of a file inside a package is not supported (see [Only the package root is exported](#deep-imports)). Default imports are the exception: electron-builder, app-builder-lib, builder-util, builder-util-runtime, dmg-builder and electron-publish have named exports only, so `import electronBuilder from "electron-builder"`, which worked with the CommonJS v26 packages, fails in an ES module; import the names (`import { build } from "electron-builder"`). This covers the build tools, which run on the build machine's Node.js; electron-updater runs in your app, on the Node.js of its Electron version: see [electron-updater 7 is an ES module](./v27-runtime-changes.md#electron-updater-esm) and [electron-updater has named exports only](./v27-runtime-changes.md#electron-updater-named-exports-only).

**`moduleResolution`** — the packages are ES modules with `exports` maps and full TypeScript declarations. In an ES module project (`"type": "module"`, or `.mts` files), `"node16"`, `"nodenext"` and `"bundler"` (recommended) work. In a CommonJS project, TypeScript rejects an import of these packages with `"module": "node16"` (TS1479; TS1541 for `import type`), and with `"nodenext"` on TypeScript older than 5.8: use `"module": "nodenext"` with TypeScript 5.8 or later, `"module": "commonjs"` (`"node"` resolution), `"bundler"` where a bundler or a runner such as tsx compiles the code, or make the file an ES module.

<details>
<summary>Why native ESM?</summary>

`electron-builder` historically shipped CommonJS. The move to native ESM was driven by the ecosystem: major dependencies (`chalk`, `figures`, `ora`, etc.) have dropped CJS support, and Node.js 22.12's stabilized `require(esm)` makes it safe to ship ESM without breaking CJS consumers. The minimum was set to 22.12.0 specifically because earlier Node.js versions require `--experimental-require-module` to `require()` an ESM package.

</details>

### Only the package root is exported {#deep-imports}

**How you'll find out:** `ERR_PACKAGE_PATH_NOT_EXPORTED` when a build script, hook, plugin or custom target imports a file inside a package.

Every package has an `exports` map, and its compiled files moved from `out/` to `dist/`. Deep imports such as `require("app-builder-lib/out/…")`, `electron-builder/out/…`, `builder-util/out/…` and `electron-updater/out/…` fail, and so do the `dist/` paths. `<package>/package.json` resolves. `<package>/internal` is for electron-builder's own packages and tests: it is not a public API and can change in any release.

electron-updater's `GenericProvider` and the helpers of `electron-updater/out/providers/Provider` and `electron-updater/out/util` (`parseUpdateInfo`, `resolveFiles`, `getFileList`, `findFile`, `newUrlFromBase`, `getChannelFilename`) have no export at the package root: a custom provider extends `Provider` and implements them itself.

**Action:** import from the package root instead.

### `electron-forge-maker-*` plugins {#electron-forge-maker-plugins}

**How you'll find out:** Nothing to announce: no config change is needed.

The four Forge maker plugins (`electron-forge-maker-appimage`, `electron-forge-maker-nsis`, `electron-forge-maker-nsis-web`, `electron-forge-maker-snap`) are now native ES modules. Electron Forge loads them via dynamic `import()` internally, so no config changes are required.

Their default export is a maker class that Electron Forge 6 and later can load (`{ name: "electron-forge-maker-nsis", config }`) or that you can instantiate (`new MakerNsis(config)`, also a named export); the `config` is the target's options. Calling the default export as an Electron Forge 5 maker function works too. See [Electron Forge Integration](../features/electron-forge.md).

---

## Programmatic & plugin-author API changes {#programmatic-plugin-author-api-changes}

> **The `info` and `platformSpecificBuildOptions` changes only affect TypeScript code (a plugin, a custom target or a hook) that reads them from a `packager` object.** Standard project configurations are unaffected.

### `devMetadata` / `extraMetadata` (programmatic `PackagerOptions`) {#devmetadata-extrametadata-programmatic-packageroptions}

**How you'll find out:** **Fails the build** (these fields have thrown since v22).

These fields in the programmatic `PackagerOptions` API are removed (they have thrown `InvalidConfigurationError` since v22).

```ts
// Before
await build({ targets: Platform.MAC.createTarget(), devMetadata: { … }, extraMetadata: { … } })
// After
await build({ targets: Platform.MAC.createTarget(), config: { extraMetadata: { … } } })
```

A `devMetadata` key in the configuration fails the build too: move its options to the configuration root.

### `info: Packager` is now `protected`

**How you'll find out:** **TypeScript error only.** Plain JavaScript keeps working.

`PlatformPackager` exposed a **public** `info: Packager` field in v26. In v27 it is **`protected`** — a **hard compile break**, not a soft deprecation: external code that chains through `.info.` (a custom target, or a plugin importing `app-builder-lib`) no longer type-checks. All commonly-needed properties are now directly accessible on `PlatformPackager` — drop the `.info.` chain:

| v26 | v27 |
|---|---|
| `packager.info.tempDirManager` | `packager.tempDirManager` |
| `packager.info.metadata` | `packager.metadata` |
| `packager.info.framework` | `packager.framework` |
| `packager.info.cancellationToken` | `packager.cancellationToken` |
| `packager.info.repositoryInfo` | `packager.repositoryInfo` |
| `packager.info.relativeBuildResourcesDirname` | `packager.relativeBuildResourcesDirname` |
| `packager.info.stageDirPathCustomizer` | `packager.stageDirPathCustomizer` |
| `packager.info.areNodeModulesHandledExternally` | `packager.areNodeModulesHandledExternally` |
| `packager.info.isPrepackedAppAsar` | `packager.isPrepackedAppAsar` |
| `packager.info.appDir` | `packager.appDir` |
| `packager.info.getWorkspaceRoot()` | `packager.getWorkspaceRoot()` |
| `packager.info.emitArtifactBuildStarted(e)` | `packager.emitArtifactBuildStarted(e)` |
| `packager.info.emitArtifactBuildCompleted(e)` | `packager.emitArtifactBuildCompleted(e)` |
| `packager.info.emitArtifactCreated(e)` | `packager.emitArtifactCreated(e)` |
| `packager.info.emitMsiProjectCreated(p)` | `packager.emitMsiProjectCreated(p)` |
| `packager.info.emitAppxManifestCreated(p)` | `packager.emitAppxManifestCreated(p)` |

The getters already on `PlatformPackager` in v26 are unchanged (`config`, `projectDir`, `buildResourcesDir`, `packagerOptions`, `appInfo`, `debugLogger`).

<details>
<summary><code>PlatformPackager.info</code> is now protected</summary>

The public `info: Packager` field created a hard coupling: any internal `Packager` refactor became a breaking change for all plugins. In v27, direct pass-through getters and methods were added for the properties plugin authors actually need, and `info` was changed from `public` to **`protected`**. This is a hard break in v27 (not a deferred deprecation): external `packager.info.X` access no longer compiles, so migrate to the direct getters listed above.

</details>

### `platformSpecificBuildOptions` is now `protected`

**How you'll find out:** **TypeScript error only.** Plain JavaScript keeps working.

External consumers should use the two new public helpers instead:

| Access pattern | v27 replacement |
|---|---|
| `packager.platformSpecificBuildOptions` (direct read) | `packager.platformOptions` |
| `deepAssign({}, packager.platformSpecificBuildOptions, config.X)` | `packager.getOptionsForTarget<T>("X")` |

`platformOptions` is a typed getter returning the same platform-level config object. `getOptionsForTarget<T>(key)` performs the standard merge of platform options with the named per-target key (e.g. `"appx"`, `"msi"`) and returns the result as `T`. Code outside a `PlatformPackager` subclass, such as a custom target or a hook, reads `packager.platformOptions`; a subclass keeps `this.platformSpecificBuildOptions`.

### Other `PlatformPackager` and `MacPackager` signatures {#other-platformpackager-and-macpackager-signatures}

**How you'll find out:** **TypeScript error**; in plain JavaScript the arguments of `doSignAfterPack` shift.

`doSignAfterPack` takes `platformType` as its fourth parameter, before `arch`; `MacPackager.applyCommonInfo(appPlist, contentsPath, cascadedOptions)` takes the cascaded `mac`/`mas` options; `MacPackager.doSign(opts, signConfig, identity)` takes the `sign` value of that configuration; `MacPackager.signMas` is removed (override `sign(appPath, arch, targetPlatform)`); the `AppInfo` constructor takes no `normalizeNfd` argument.

### Custom electron-updater subclasses {#custom-electron-updater-subclasses}

**How you'll find out:** **TypeScript error** in a subclass; **silent** for a `doInstall` override in an `NsisUpdater`, `DebUpdater`, `RpmUpdater` or `PacmanUpdater` subclass, and for a `runCommandWithSudoIfNeeded` override in a `DebUpdater`, `RpmUpdater` or `PacmanUpdater` subclass.

A subclass of an electron-updater updater meets changed protected members: `_logger`, `spawnSyncLog()`, and the `runCommandWithSudoIfNeeded(commandWithArgs, elevation)` and `sudoWithArgs()` of `DebUpdater`, `RpmUpdater` and `PacmanUpdater`. These updaters run the install commands that `resolveInstallPlan(installerPath)` returns. `quitAndInstall()`, `installAsync()` and the install at launch call `doInstallAsync`, so a `doInstall` override in an NSIS, deb, rpm or pacman updater subclass runs only for the install on quit and for `install()`, and so does a `runCommandWithSudoIfNeeded` override in a deb, rpm or pacman updater subclass: their `doInstallAsync` runs the install commands through `runCommandWithSudoIfNeededAsync`. Each change and its replacement is listed under [Custom updater subclasses: changed protected members](./v27-runtime-changes.md#updater-subclass-protected-members) on the Runtime page.

**Action:** only for an updater subclass: update it as described there.

---

## Removed exports {#removed-exports}

**How you'll find out:** **TypeScript error.** In plain JavaScript, an ES module import of a removed builder-util function fails when the module loads, and `require()` returns `undefined` for it.

`SnapOptions` is removed from the public exports of `app-builder-lib` and `electron-builder`: type the `snapcraft` configuration with `SnapcraftOptions` from `app-builder-lib`, or `Configuration["snapcraft"]` (see the [`snapcraft`](./v27-config-changes.md#snap-snapcraft) config shape). `CustomNsisBinary` is removed from the public exports of `app-builder-lib`, together with the [`customNsisBinary` option](./v27-config-changes.md#customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis); use `ToolsetCustom` (for `toolsets.nsis`). The `ProtonFramework` and `LibUiFramework` classes, which a build script reached only through `app-builder-lib/out/…` (the package roots never exported them), are deleted with the Proton and LibUI framework support. A `framework` key fails the build, whatever its value; `electron-builder migrate-schema` removes it. electron-builder 27 builds only Electron apps: build a Proton or LibUI app with electron-builder 26 — see [`framework` removed](./v27-config-changes.md#framework-nodeversion-launchuiversion).

builder-util does not export `getUserDefinedCacheDir` or `resolveEnvToolsetPath`: read `process.env.ELECTRON_BUILDER_CACHE` for a cache directory the user set, and supply a custom toolset as a `toolsets.*` `{ url, checksum }` object (see [Toolset env-var overrides removed](./v27-build-changes.md#toolset-env-var-overrides-removed)).

### Renamed type exports {#renamed-type-exports}

**How you'll find out:** **TypeScript error only.**

These exported TypeScript types were **renamed with no compatibility alias** — `import { OldName }` is now a hard compile error. Update the import to the new name:

| v26 export | v27 export |
|---|---|
| `ElectronDownloadOptions` | `ElectronGetOptions` |
| `WindowsAzureSigningConfiguration` | `WindowsAzureSigningConfig` |
| `WindowsSigntoolConfiguration` | `WindowsSigntoolSigningConfig` |

`ElectronGetOptions` is re-exported from the top-level `electron-builder` package, so this affects ordinary TypeScript consumers, not just `app-builder-lib` plugin authors.

### builder-util-runtime: a cross-origin header policy per `HttpExecutor` {#builder-util-runtime-cross-origin-headers}

**How you'll find out:** Nothing to announce: new, optional APIs.

An `HttpExecutor` follows each redirect to another origin with the headers its cross-origin header policy chooses. electron-updater's executor asks the app's [`autoUpdater.crossOriginHeaders`](./v27-runtime-changes.md#cross-origin-headers); electron-builder's publishers use the default policy, which sends only the headers that carry no credential (see [the next section](#builder-util-runtime-default-cross-origin-headers)). A redirect to another origin never carries the request's `auth` option (Basic credentials); with `DEBUG=electron-builder`, a debug line names both origins when it drops one.

- `CrossOriginHop`: `{ from: URL, to: URL }`, a request or redirect to another origin: the URL its headers are meant for (the feed, or the URL that redirected) and the URL on the other origin.
- `CrossOriginHeaderPolicy`: `(headers: OutgoingHttpHeaders, hop: CrossOriginHop) => OutgoingHttpHeaders`, gets a copy of the headers about to be sent and returns the ones to send; a throw fails the request. An `HttpExecutor` takes one as its constructor argument (`executor.crossOriginHeaderPolicy`), and `HttpExecutor.prepareRedirectUrlOptions(redirectUrl, options, policy)` as its third.
- `ApiRequestOptions.ownHeaders` and `DownloadOptions.ownHeaders`: the headers a request builds for itself (such as `Accept` or `Range`), part of its `headers` too. A hop to another origin adds back the ones the policy left out, and the default `User-Agent` and `Cache-Control` (see `configureRequestOptions`).
- `HttpExecutor.crossOriginHeaders(headers, ownHeaders, hop, policy)`: the headers to send to `hop.to` for a request whose headers are meant for `hop.from`. All of them, without calling the policy, when `to` is on the same origin; else what the policy returns, with the own headers it left out. It never changes `headers`.

**Action:** none for these APIs. To choose the headers a redirect to another origin sends yourself, pass a `CrossOriginHeaderPolicy` to your `HttpExecutor` subclass's constructor.

### builder-util-runtime: a redirect to another origin sends only the headers that carry no credential {#builder-util-runtime-default-cross-origin-headers}

**How you'll find out:** **Warns during the build** when a request through builder-util's `httpExecutor` or another `NodeHttpExecutor` without a policy of its own (a custom publisher's, for example) follows a redirect to another origin without some of its headers: once per process, at the first such redirect, naming the headers it did not forward (never their values) and both origins, with a link here. Leaving out only the well-known credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `PRIVATE-TOKEN`, `X-Api-Key`, `X-Auth-Token`, `X-Access-Token`, `X-GitLab-Token`, `X-CSRF-Token`) is not announced. A subclass of builder-util-runtime's `HttpExecutor` that passes no policy gets no warning: **Silent**.

An `HttpExecutor` without a cross-origin header policy of its own sends a redirect to another origin (another scheme, host or port; an `http` → `https` upgrade of the same host on the default ports is the same origin) only the headers that carry no credential: `Accept`, `Accept-Encoding`, `Accept-Language`, `Cache-Control`, `Content-Encoding`, `Content-Language`, `Content-Length`, `Content-Type`, `If-Match`, `If-Modified-Since`, `If-None-Match`, `If-Range`, `If-Unmodified-Since`, `Pragma`, `Range` and `User-Agent`. Every other header, a custom one too, stays on the original origin, so a credential in a header of any name, such as `X-Api-Token`, never reaches the other origin. The request's own headers (`ownHeaders`) and the default `User-Agent` and `Cache-Control` are always sent, and its `auth` option never is.

This is the policy of builder-util's `httpExecutor`, which electron-builder's publishers use, and of every `HttpExecutor` subclass that passes no policy to its constructor. The built-in publishers send their tokens in `Authorization` or `PRIVATE-TOKEN`, which stay on the original origin. electron-updater is not affected: its requests and redirects to another origin send what the app's [`autoUpdater.crossOriginHeaders`](./v27-runtime-changes.md#cross-origin-headers) keeps.

**Action:** if a server on another origin needs one of your headers after a redirect, send the request to that server yourself, with the header, so that the header goes only to the origin it is meant for. Or pass a `CrossOriginHeaderPolicy` to the executor's constructor that keeps it for that origin:

```ts
import { httpExecutor, NodeHttpExecutor } from "builder-util"

// the default policy, plus the X-Upload-Ticket header (set as "x-upload-ticket") on a redirect to uploads.example.com and no other origin
const executor = new NodeHttpExecutor((headers, hop) => {
  const { "x-upload-ticket": ticket, ...otherHeaders } = headers
  const sent = httpExecutor.crossOriginHeaderPolicy(otherHeaders, hop)
  return hop.to.origin === "https://uploads.example.com" && ticket != null ? { ...sent, "x-upload-ticket": ticket } : sent
})
```

### Custom electron-updater providers return a URL from `feedBaseUrl` {#custom-provider-feed-base-url}

**How you'll find out:** a custom provider class without it is a **TS error** (`Provider.feedBaseUrl` is abstract); in plain JavaScript, or when it returns anything but a URL, the update check **fails at run time** with `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED`, naming the provider class and what it returned, before the provider gets any request header, with a link here. A provider constructed with runtime options without a `crossOriginHeaderPolicy` throws `ERR_UPDATER_CROSS_ORIGIN_HEADER_POLICY_MISSING`.

Every update provider returns the URL of its update feed:

```ts
abstract class Provider<T extends UpdateInfo> {
  /** Required. The update feed: its origin gets every request header. */
  abstract get feedBaseUrl(): URL
}
```

Downloads and the provider's own update info requests (the channel file, or an API request through `httpRequest`) on the feed's origin get every request header; any other origin gets only the headers the app's [`autoUpdater.crossOriginHeaders`](./v27-runtime-changes.md#cross-origin-headers) keeps, with the feed URL as the hop's `from`. `feedBaseUrl` is required and returns a URL; `null`, or any other value that is not a URL, fails the update check with `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED` before any request, so this applies to every custom provider that does not extend a built-in one, whether or not it sends credentials.

The built-in providers (generic, s3, spaces, r2, github, gitlab, bitbucket, keygen) return their feed URL, so a provider that extends an exported one (`GitHubProvider`, `PrivateGitHubProvider`, `GitLabProvider`, `BitbucketProvider` or `KeygenProvider`) inherits it. Private GitHub returns the GitHub API (`api.github.com`, or the Enterprise `host`), whose asset URLs its requests use with the token. A provider built on another copy of electron-updater passes the check when it returns a URL, and its own update info requests keep the header rules of that copy.

`ProviderRuntimeOptions`, the runtime options electron-updater passes to a provider's constructor, has a required `crossOriginHeaderPolicy` (a `CrossOriginHeaderPolicy`), which electron-updater sets to its own, the one that asks the app's `crossOriginHeaders`. A provider constructed with runtime options whose `crossOriginHeaderPolicy` is not a function throws `ERR_UPDATER_CROSS_ORIGIN_HEADER_POLICY_MISSING`, with a link here. Code that constructs a built-in provider itself passes on the runtime options it was given, spreading them to change another field (e.g. `{ ...runtimeOptions, isUseMultipleRangeRequest: false }`).

**Action:** return the feed URL from `feedBaseUrl` in a custom provider that does not extend a built-in one. If its update checks call an API on another origin that needs your request headers, the app keeps them for that origin in `autoUpdater.crossOriginHeaders`; the headers passed in `httpRequest`'s `headers` argument go through it too, their `Accept` excepted:

```ts
class MyProvider extends Provider<UpdateInfo> {
  get feedBaseUrl(): URL {
    return new URL("https://updates.example.com/")
  }
  // getLatestVersion(), resolveFiles(), …
}
```

---

## Build hooks & custom signers {#build-hooks-custom-signers}

### Hooks reading `files`, `extraResources` or `extraFiles` {#hooks-reading-file-options}

**How you'll find out:** reading a key **warns during the build** once per key; assigning one **fails the build**.

**Code that reads `files`, `extraResources` or `extraFiles` from the loaded configuration** (a hook reading `context.packager.config.files` or `context.packager.platformOptions.extraResources`, a `build()` caller reading `buildResult.configuration.extraFiles`) gets the `fileOptions` value: the loaded configuration and its platform sections forward these reads to `fileOptions`, logging one warning per key. These forwarding properties are not enumerable, so they never appear in the effective configuration (`builder-effective-config.yaml`), in `JSON.stringify` output or in `Object.keys`. Assigning one of them (for example `context.packager.config.files = […]` in a hook) throws a configuration error naming the `fileOptions` property to set instead. Read and write `fileOptions.files` / `fileOptions.extraResources` / `fileOptions.extraFiles` directly. The config change itself is described under [`files` / `extraResources` / `extraFiles` → `fileOptions`](./v27-config-changes.md#file-options-fileoptions).

### `afterSign` runs only when something was signed {#aftersign-runs-only-when-signed}

**How you'll find out:** **Warns during the build** when an `afterSign` hook is configured and nothing was signed, with a link here.

`afterSign` runs after electron-builder or a custom sign hook signed at least one file. It does not run in an unsigned Windows or macOS build: without a certificate, with `win.sign: false`, or, for macOS, in a pull-request build or on a host other than macOS. v26 ran it for every Windows and macOS build except a Windows build with `signAndEditExecutable: false`.

A `PlatformPackager` subclass that overrides `signApp` returns a `SigningResult` instead of a boolean: `"signed"`, `"signed:custom"` or a `"skipped:…"` reason. `SigningResult` and `isSignResultSigned` are exported from `app-builder-lib`. In plain JavaScript, an override that returns `true` counts as not signed.

`WinPackager.signIf(file)` resolves a `SigningResult`, and `signFile()` of `WindowsSignToolManager` (`SigntoolSignManager`) a `SignFileResult`, where electron-builder 26 resolved a boolean. Every result is a non-empty string, so a test such as `if (await packager.signIf(file))` is true for a skipped file too: test the result with `isSignResultSigned(result)`.

**Action:** move steps that must also run in unsigned builds to `afterPack`. Return a `SigningResult` from a `signApp` override, and test a `signIf` or `signFile` result with `isSignResultSigned()`.

### Programs started through builder-util or `packager.vm` get no credential variables {#child-processes-get-no-credential-variables}

**How you'll find out:** **Info log only.** On Windows, the first program started this way logs the names of the variables left out, with a link here.

A program started through builder-util's `exec`, `spawn`, `doSpawn`, `spawnAndWrite` or `spawnAndWriteWithOutput` without an `env` gets the build's environment without the variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASS`, `CREDENTIAL`, `CSC` or `AUTH` (ignoring case), on every platform, Windows included. Names are matched as substrings, so `APPLE_API_KEY_ID`, `CSC_KEYCHAIN`, `GIT_ASKPASS`, `SSH_AUTH_SOCK` and `GIT_AUTHOR_NAME` are left out as well. A packager's `vm` (`(await packager.vm.value).exec(…)`) starts from that environment and adds the `env` you pass. Hooks themselves run in electron-builder's process and see the whole environment.

**Action is required only if** a hook or plugin starts a program this way on Windows and the program reads a credential from the environment, such as a signing tool's API key. With builder-util's `exec` / `spawn`, an `env` you pass is the program's whole environment, so pass `env: { ...process.env }` and add what the program needs. With `packager.vm`'s `exec`, pass only the variables it needs.

### Also affecting hooks and custom signers {#also-affecting-hooks}

These are documented on other pages:

- **`afterPack` hooks on macOS:** with Electron 41+, the Electron Framework is patched and signed again ad hoc after `afterPack`. If you sign the app in `afterPack`, or change `app.asar` / `Info.plist` after it, see [the ASAR integrity digest](./v27-runtime-changes.md#macos-asar-integrity-digest).
- **Custom Windows signing hooks** move to `win.sign.sign` ([config change](./v27-config-changes.md#custom-windows-signing-hooks-move-to-winsignsign)) and need `win.sign.publisherName` when the build writes `app-update.yml` and `win.verifyUpdateCodeSignature` is not `false` ([build check](./v27-build-changes.md#windows-publishername-is-validated-against-the-signing-certificate)).
- **Custom macOS signing functions** (`mac.sign: "./customSign.js"`) can no longer sit next to sibling signing options: see [macOS signing → `mac.sign`](./v27-config-changes.md#macos-signing-macsign).
- **`msiProjectCreated` hooks:** the generated WiX project sets `APPLICATIONFOLDER` from `INSTALLDIR` with `<SetProperty Id="APPLICATIONFOLDER" …>`, so a `SetProperty` or `SetDirectory` for `APPLICATIONFOLDER` that your hook adds fails the build with a duplicate `SetAPPLICATIONFOLDER` action: remove it. See [MSI: `INSTALLDIR` sets the install directory](./v27-runtime-changes.md#msi-installdir) and [Install directory](../msi.md#install-directory).

---

## Custom scripts {#custom-scripts}

A custom NSIS script that hard-codes a file-association ProgID is affected by the [NSIS ProgID format change](./v27-runtime-changes.md#nsis-file-association-progid-format-changed).

### NSIS `customInstallMode` macro guard {#nsis-custominstallmode-macro-guard-casing-corrected}

**How you'll find out:** Nothing to announce: no action is needed.

The guard around the `customInstallMode` macro in `multiUserUi.nsh` uses the documented name, `customInstallMode`. NSIS compares macro names without regard to case, so electron-builder 26 and 27 both insert a `customInstallMode` macro of a custom NSIS script, whatever its casing, on the install-mode page of assisted multi-user installers.

### Linux maintainer-script EJS template syntax {#linux-maintainer-script-ejs-template-syntax}

**How you'll find out:** **Fails the build** when a maintainer script still contains an EJS tag.

The legacy `<%= varName %>` EJS interpolation in Linux maintainer scripts (e.g. FPM `after-install`/`after-remove`) is removed. Use shell-style `${varName}` instead.

---

## Internal changes (non-user-facing)

These changes have no impact on your build configuration or the public API. They are listed for transparency about what shipped in v27.

<details>
<summary>Show internal changes</summary>

- **Native ESM build pipeline.** Babel was removed entirely; packages are compiled by `tsc` to native ESM with full type declarations.
- **Code-quality modernization.** Production code paths adopt native Node.js APIs and modern TypeScript patterns (`sleep()` from `timers/promises`, native process signal handlers, `Error.cause`, `Reflect.get`/`set`, the WHATWG `URL` API, SHA-256 for WiX directory-ID generation).
- **Dead-code removal.** `ProtonFramework`, `LibUiFramework`, and `binDownload.ts` were deleted; all binary downloads were consolidated into a single `downloadBuilderToolset` path.
- **Flags consolidation.** All boolean `process.env` flags were consolidated into a single `flags.ts`, and `validateShellEmbeddable` moved to `builder-util/envUtil`.
- **Source reorganization.** Platform-specific files were split into per-platform subdirectories. Files moved, so deep imports of them fail: see [Only the package root is exported](#deep-imports).
- **Test suite.** Duplicated test files were replaced by runtime-generated tests that fan out across toolset version combinations.
- **`@electron/*` dependency major bumps.** `@electron/get` 3→5 (now `fetch`-based; drives the [`electronGet`](./v27-config-changes.md#electrondownload-electronget) rename), `@electron/osx-sign` 1→2 and `@electron/universal` 2→3 (drive the [`mac.sign`](./v27-config-changes.md#macos-signing-macsign) / [`mac.universal`](./v27-config-changes.md#macuniversal) pass-throughs), plus `@electron/asar` 3→4, `@electron/notarize` 2→3, and `@electron/fuses` 1→2. The fuses bump adds an optional `wasmTrapHandlers?: boolean` field to `electronFuses`; no existing fuse field was removed.

</details>
