---
title: "v27 Breaking Changes"
---

# v27 Breaking Changes

:::danger[Read this before upgrading to v27]
v27 moves the entire electron-builder ecosystem to **native ES modules**, raises the minimum runtime to **Node.js 22.12.0**, and **hard-deletes the deprecated APIs** that accumulated since v22. Every breaking change in the release is catalogued in this section.

**Every project needs Node.js 22.12.0 or later and one run of `electron-builder migrate-schema`. A project that ships auto-updates also has to:**

- set `autoUpdater.crossOriginHeaders` in the app before its first update check (e.g. `autoUpdater.crossOriginHeaders = () => []`) and depend on electron-updater 7, or keep electron-updater 6 and set `"electronUpdaterCompatibility": ">=6"` ([cross-origin headers](./v27-runtime-changes.md#cross-origin-headers), [block map format](./v27-build-changes.md#block-map-format-follows-electronupdatercompatibility));
- give every pipeline that publishes an update-manifest signing key (`electron-builder create-update-key`, then `ELECTRON_BUILDER_UPDATE_SIGN_KEY`), or set `updateManifest: false` ([signed update manifests](./v27-build-changes.md#signed-update-manifests-are-required));
- for an unsigned Windows `nsis` / `nsis-web` build that writes `app-update.yml` (from a publish configuration, or a GitHub `repository` in `package.json`), set `win.sign.publisherName`, or `win.verifyUpdateCodeSignature: false` if its updates are not Authenticode-signed ([missing `publisherName`](./v27-build-changes.md#missing-publishername-fails-update-verification)).

Run the automated migrator and follow the step-by-step **[migration walkthrough →](./v26-to-v27.md)**.
:::

This section is the **canonical reference for _what_ changed** in v27. For the **_how_ — the ordered upgrade steps, the automated migrator, and the checklist** — see the [v26 → v27 migration walkthrough](./v26-to-v27.md). New, additive features are listed on [What's New in v27](./whats-new-v27.md).

- The `build()` API is unchanged; configuration keys that were renamed or restructured are rewritten automatically by `migrate-schema`, which warns about each value it drops (e.g. `electronDownload.customDir`), and exported types that survive keep their shape.
- CJS `require()` from the package root continues to work without code changes on supported Node.js versions; [only the package root is exported](./v27-developer-changes.md#deep-imports). That covers the build tools: in the app, an unbundled CommonJS main process needs Electron 34.5 or later to `require()` electron-updater 7 ([electron-updater 7 is an ES module](./v27-runtime-changes.md#electron-updater-esm)).
- Every **config-level** breaking change that has a mechanical v27 equivalent is rewritten automatically by `electron-builder migrate-schema` (look for the **Auto** ✓ marker on the [Config page](./v27-config-changes.md)), and the config keys it cannot rewrite are reported with a warning. Runtime, CLI, env-var, and behavior changes require manual action — see [what `migrate-schema` does and does not do](#new-command-migrate-schema).
- Coming from a v27 prerelease (`27.0.0-alpha.*`, electron-updater `7.0.0-alpha.*`)? Also read [Upgrading from a v27 prerelease](#upgrading-from-a-v27-prerelease).

:::tip[Run the automated migrator first]
```bash
electron-builder migrate-schema            # apply changes in place
electron-builder migrate-schema --dry-run  # preview only
```
This handles every change marked **Auto ✓** on the [Config page](./v27-config-changes.md). See the [walkthrough](./v26-to-v27.md#step-1-run-the-automated-migrator) for flags and serialization caveats.
:::

---

## Breaking changes at a glance

The changes are split by where you fix them. Each page opens with its own at-a-glance table, and each entry says how the build tells you about it.

| Page | What's on it |
|---|---|
| **[Config](./v27-config-changes.md)** | Removed, renamed and restructured config keys. `migrate-schema` rewrites most of them; any left behind fail the build. |
| **[Build & Publish](./v27-build-changes.md)** | Node.js and CLI, toolsets and environment variables, dependency collection and validation, signing checks, publishing and update metadata, Flatpak build tooling. |
| **[Runtime (Shipped App)](./v27-runtime-changes.md)** | What changes on users' machines: auto-update defaults and the electron-updater API, macOS entitlements and DMG, NSIS file associations, the MSI install directory, the Linux launcher, Flatpak and Snap defaults. |
| **[Developer-Only](./v27-developer-changes.md)** | Only if you write code against electron-builder: ESM packaging, the programmatic and plugin APIs, build hooks and custom signers, custom NSIS and maintainer scripts, type exports. |

---

## How v27 tells you about breaking changes {#how-v27-announces-breaking-changes}

Most v27 breaking changes announce themselves when a build runs into them:

- **Removed or moved config keys** fail the build with one error that lists each key, its replacement where it has one and a link to its section.
- **Most build and publish changes** fail the build or log a warning with a link to their section: missing dependencies, mismatched native binaries, removed environment variables, signing-key and publisher checks, Flatpak and Snap defaults, and more.
- **Some runtime defaults** are reported by `migrate-schema` (`nsis-web` installers, per-machine NSIS builds, macOS entitlements, feed URLs with a query string, feeds over plain `http`), the build warns when no file of the app mentions `crossOriginHeaders` (in a file that bundles electron-updater, only an assignment counts), and electron-updater logs a warning when app code uses a changed API.

The quickest way through an upgrade is:

1. Run `migrate-schema`.
2. Run a normal build.
3. Run a **publishing** build: the signing-key, S3 and update-feed checks fail the build only when publishing (the signing-key checks also under `forceCodeSigning`).
4. Follow the links in any errors or warnings.
5. Check the list below: those changes won't tell you.

## Changes that won't tell you {#changes-that-wont-tell-you}

### Silent {#silent}

| Change | Affects you if | Page |
|---|---|---|
| [DMG `filesystem` defaults to APFS](./v27-runtime-changes.md#dmg-filesystem-defaults-to-apfs) | You support macOS older than 10.13 (High Sierra) | Runtime |
| [macOS: file names inside a signed app are in NFD form](./v27-runtime-changes.md#macos-nfd-file-names) | Your signed app compares the file names `fs.readdir` returns with NFC strings, for files with non-ASCII names | Runtime |
| [`http-parser` dropped from the default pacman `depends`](./v27-runtime-changes.md#pacman-default-dependencies-changed) | Your Arch package relies on `http-parser` | Runtime |
| [deb, rpm and the other fpm targets launch through a `*-launcher` script; AppImage adds `--no-sandbox` only for the legacy FUSE2 runtime](./v27-runtime-changes.md#linux-launcher-entrypoint) | You ship a custom `.desktop` file, AppArmor profile or MIME handler, or need the Chromium sandbox off in an AppImage | Runtime |
| [Flatpak: the MIME types of file associations are declared](./v27-runtime-changes.md#flatpak-mime-types) | A `fileAssociations` entry of your flatpak sets the `mimeType` of a standard type, such as `text/markdown`: the desktop shows the description the flatpak declares for it (the association's `description`, else `<productName> document`) for every file of that type | Runtime |
| [Windows update signature verification fails closed](./v27-runtime-changes.md#windows-update-signature-verification-fails-closed) | Your users' machines may block PowerShell (AppLocker / WDAC), or your update installers are catalog-signed. Updates fail only on those machines | Runtime |
| [NSIS update installers must carry the update's version](./v27-runtime-changes.md#nsis-update-installers-must-carry-the-updates-version) | You change an installer's version resource after the build, or write `latest.yml` yourself, without signing update manifests. Updates fail with `ERR_UPDATER_INSTALLER_VERSION_MISMATCH` | Runtime |
| [An `nsis-web` installer started as an update needs a package file](./v27-runtime-changes.md#an-nsis-web-installer-started-as-an-update-needs-a-package-file) | You write the `latest.yml` of an `nsis-web` release yourself, without its `packages` | Runtime |
| [NSIS update installer start and `elevate.exe`](./v27-runtime-changes.md#nsis-update-installer-start-and-elevate-exe) | Security software on your users' machines blocks the update installer, or your app is installed for all users in a folder users can write to (updates fail only on those machines), or you publish a per-machine build as an update of an app installed per user | Runtime |
| [MSI: `INSTALLDIR` sets the install directory](./v27-runtime-changes.md#msi-installdir) | A deployment of yours passes `INSTALLDIR` on the `msiexec` command line: the app installs into that directory when an administrator or SYSTEM (Intune, Configuration Manager) starts the installation, or when Windows Installer doesn't elevate it, so point a detection rule that names the default path at it | Runtime |
| [Linux: gksudo, kdesudo and beesu are not used](./v27-runtime-changes.md#linux-gksudo-kdesudo-and-beesu-are-not-used) | Your users' machines have `gksudo`, `kdesudo` or `beesu` but no polkit (`pkexec`): the update is elevated with `sudo`, which an app started from the desktop can ask for the password only through an askpass helper | Runtime |
| [Linux: updates are elevated only with programs from the system directories](./v27-runtime-changes.md#linux-update-elevation) | Your users' machines have the elevation helper or the package manager outside `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`. Updates fail only on those machines | Runtime |
| [Linux: pkexec and sudo install a copy of the package that root checks](./v27-runtime-changes.md#linux-update-checked-copy) | Your users' machines lack `sha512sum` or room for a copy of the package in `/var/tmp` (updates fail there), or your users update with `sudo`, which asks for the password for each command of the install where sudoers requires one | Runtime |
| [Each updater takes only an update file of its own type](./v27-runtime-changes.md#update-file-type) | Your `artifactName` leaves out `${ext}`, or a `latest*.yml` you write yourself names a file without its extension | Runtime |
| [Downloaded updates are checked again right before they are installed](./v27-runtime-changes.md#downloaded-updates-are-checked-again-before-they-are-installed) | Your app changes a downloaded update file in the updater's cache (for example in `verifyUpdateFile`), a `latest*.yml` you write lists a file without a `sha512` (or legacy `sha2`), or an updater subclass downloads another file than its `findUpdateFile` picks | Runtime |
| [Full downloads stop at the declared size](./v27-runtime-changes.md#full-downloads-stop-at-the-declared-size) | A release step of yours changes an update file after `latest*.yml` is written (for example, signs the installer again) and updates its `sha512` but not its `size`: a download larger than the declared `size` fails | Runtime |
| [Channel files are limited to 10 MiB](./v27-runtime-changes.md#channel-files-are-limited-to-10-mib) | A `latest*.yml` of yours is larger than 10 MiB (for example, with very large `releaseNotes`) | Runtime |
| [Update manifests whose YAML aliases expand too far are rejected](./v27-runtime-changes.md#update-manifest-yaml-aliases-are-limited) | A tool of your own writes `latest*.yml` with YAML aliases | Runtime |
| [An update manifest key that cannot be read fails the update check](./v27-runtime-changes.md#unreadable-update-manifest-key) | You write `app-update.yml` yourself, set `autoUpdater.updateManifestPublicKey`, or run the updater outside Electron in tests | Runtime |
| [The `nsis-web` installer verifies its app package](./v27-runtime-changes.md#disablewebinstaller-defaults-to-true) | You run one web installer with a `--package-file` from another build, or start it with a `--package-file` that may not exist (it aborts with exit code `2`) | Runtime |
| [`verifyUpdateCodeSignature` renamed (shim until electron-updater 8)](./v27-runtime-changes.md#verifyupdatecodesignature-renamed-to-verifyupdatefileauthenticodesignature) | Your app sets `verifyUpdateCodeSignature`, or a subclass redeclares `_verifyUpdateCodeSignature` | Runtime |
| [Custom updater subclasses: a `doInstall` override runs only for the install on quit and `install()`](./v27-runtime-changes.md#updater-subclass-protected-members) | Your NSIS, deb, rpm or pacman updater subclass overrides `doInstall` but not `doInstallAsync`, your deb, rpm or pacman updater subclass overrides `runCommandWithSudoIfNeeded` but not `runCommandWithSudoIfNeededAsync`, or a plain JavaScript subclass uses what `spawnSyncLog()` returns | Runtime |
| [Docker images moved to `ghcr.io/electron-userland/builder`](./v27-build-changes.md#docker-images-moved-to-ghcr) | You use the `electronuserland/builder` images in `docker run`, `FROM` lines or CI | Build |
| [`latest*.yml` drops the top-level `path` / `sha512`](./v27-build-changes.md#latestyml-drops-legacy-top-level-pathsha512) | App code or tooling reads `info.path` / `info.sha512`, or you still ship electron-updater 2.15 or older | Build |
| [A builder-util-runtime redirect to another origin sends only the headers that carry no credential](./v27-developer-changes.md#builder-util-runtime-default-cross-origin-headers) | Your code subclasses builder-util-runtime's `HttpExecutor` without a cross-origin header policy, and a server on another origin it is redirected to needs one of your custom headers. builder-util's `NodeHttpExecutor` warns instead | Developer |
| [`doSignAfterPack` takes `platformType` before `arch`](./v27-developer-changes.md#other-platformpackager-and-macpackager-signatures) | A plain JavaScript plugin or custom target of yours calls or overrides `PlatformPackager.doSignAfterPack` | Developer |

### Info log only {#info-log-only}

| Change | Affects you if | Page |
|---|---|---|
| [Toolsets resolve to `"latest"`; Wine is the host install](./v27-build-changes.md#toolset-defaults-resolve-to-latest-newest-bundle) | On macOS, you build `msi`, `msiWrapped` or `squirrel` targets or sign with Azure Trusted Signing (install Wine); or you need a legacy bundle | Build |
| [RPM builds use a bundled `rpmbuild`](./v27-build-changes.md#rpm-builds-use-a-bundled-rpmbuild) | Your `rpm` build relies on host rpm macros (`~/.rpmmacros`, `/etc/rpm`) | Build |
| [Azure Trusted Signing uses `signtool /dlib`](./v27-build-changes.md#azure-trusted-signing-signtool-dlib-is-the-default) | You need the legacy PowerShell signing path | Build |
| [Azure Trusted Signing requires `allowedCredentials`](./v27-build-changes.md#azure-trusted-signing-allowed-credentials) | You sign with Azure Trusted Signing (`win.sign: { type: "azure" }`): list the credential types in `win.sign.allowedCredentials`, e.g. `["EnvironmentCredential"]` | Build |
| [`node_modules` are filtered by `cpu` / `os` (except macOS `universal`)](./v27-build-changes.md#node_modules-are-now-archos-filtered-on-every-build) | You bundle a cross-arch or cross-OS optional binary on purpose | Build |
| [`electron` / `electron-builder` are excluded from the copied `node_modules`](./v27-build-changes.md#redundant-production-dependencies-are-excluded-not-rejected) | You need `electron-builder` inside the app | Build |
| [Programs started through builder-util or `packager.vm` get no credential variables](./v27-developer-changes.md#child-processes-get-no-credential-variables) | A hook or plugin of yours starts a program on Windows through builder-util's `exec` / `spawn` or `packager.vm` without an `env`, and the program reads a credential such as an API key from the environment | Developer |
| [Snap core24: no `allow-sandbox` by default](./v27-runtime-changes.md#snap-core24-no-allow-sandbox-by-default) | Your publisher has been granted `allow-sandbox` and your core24 snap leaves `snapcraft.core24.plugs` unset (request `allow-sandbox` explicitly to keep Chromium's sandbox) | Runtime |

### Silent in the common case {#silent-in-the-common-case}

| Change | Affects you if | Page |
|---|---|---|
| [macOS default entitlements drop `allow-unsigned-executable-memory`](./v27-runtime-changes.md#macos-default-entitlements-tightened) | Your app needs that entitlement. Only the library-validation part gets a build warning | Runtime |
| [S3 publishing needs `awsCredentials.source`](./v27-build-changes.md#s3-publishing-requires-an-explicit-awscredentialssource) | You publish to S3. Builds that don't publish don't check it | Build |
| [Snap Store publishing and remote builds need `snapcraft.allowedCredentials`](./v27-build-changes.md#snap-store-credentials) | You publish to the Snap Store or build snaps remotely. Local builds don't check it | Build |
| [`github.host` / `gitlab.host` / `keygen.host` must be a host name](./v27-build-changes.md#publish-host-must-be-a-host-name) | Your publish `host` has user info, a query, a fragment or (outside GitLab) a path. Builds that don't publish don't check it | Build |
| [macOS: the ASAR integrity digest is embedded](./v27-runtime-changes.md#macos-asar-integrity-digest) | You merge separately built x64 and arm64 apps with `@electron/universal` yourself. The build only warns when you have an `afterPack` hook | Runtime |
| [`stagingPercentage` keeps fractions and is read with `Number()`](./v27-runtime-changes.md#staging-percentage-strings) | A `latest*.yml` of yours sets a `stagingPercentage` that is not a whole number, or `""`, `true` or `false`. electron-updater warns only for a string that `Number()` cannot read, such as `"10%"`, a list or a mapping | Runtime |

---

## What `migrate-schema` covers {#new-command-migrate-schema}

v27 adds `electron-builder migrate-schema`, which rewrites your config to v27 form in place and auto-migrates **static** (`json`/`json5`/`yaml`/package.json) **and programmatic** (`.js`/`.ts`/`.cjs`/`.mjs`) configs. TOML configs are parsed and the required changes printed, but not written. See the [walkthrough](./v26-to-v27.md#step-1-run-the-automated-migrator) for flags and the before/after of every rewrite.

**It rewrites** every entry marked **Auto ✓** on the [Config page](./v27-config-changes.md): removed keys (`electronCompile`, `framework`/`nodeVersion`/`launchUiVersion`, `disableDefaultIgnoredFiles`, `linux.syncDesktopName`, `mac.gatekeeperAssess`, and a bare `mac.sign: null`, which meant "no custom signer" in v26 and means "do not sign" in v27; a bare `mas.sign: null` or `masDev.sign: null` next to a custom signer that the section would inherit becomes `sign: {}`, which signs with the standard signer), the `nativeModules`, `asar` (root and platform-level), `fileOptions` (root and platform-level), `mac.sign`, `mac.universal`, `win.sign`, `electronGet`, and `snapcraft` restructurings, GitHub `vPrefixedTagName` → `tagNamePrefix`, `includePdb` → `fileOptions.excludedExts`, root-level `directories` in `package.json`, `null` `toolsets.*` values, the retired `toolsets.appimage` pin `"1.0.2"` (→ `"1.0.3"`), and the [keys electron-builder 26 already rejected](./v27-config-changes.md#keys-electron-builder-26-already-rejected) (`appImage.systemIntegration`, `npmSkipBuildFromSource`, `helper-bundle-id`, `squirrelWindows.noMsi`, `asar-unpack`, `asar-unpack-dir`, `asar.unpackDir`). It also rewrites the prerelease-only settings listed under [Upgrading from a v27 prerelease](#upgrading-from-a-v27-prerelease). Values with no v27 equivalent (for example `nativeRebuilder: "legacy"` or `electronDownload.strictSSL`) are dropped with a warning.

**It warns but leaves in place** what cannot be rewritten mechanically: `squirrelWindows.customSquirrelVendorDir`, a custom NSIS bundle in `customNsisBinary` / `customNsisResources` ([→ `toolsets.nsis`](./v27-config-changes.md#customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis); it does move `customNsisBinary.debugLogging` → `installerDebugLogging`), a custom `mac`, `mas` or `masDev` `sign` signer combined with sibling signing options, or a custom `mac.sign` / `mas.sign` next to the signing options of a `mas` or `masDev` section that inherits it, an `includePdb` value v26 rejected, and, in JS/TS configs, platform-level `asarUnpack` next to root-level ASAR options where the platform sets no `asar` of its own, or next to a root `asar` object that sets `unpack`, `disableSanityCheck` or `disableIntegrity`, an `includePdb` whose value is not a literal, or, for `includePdb: true`, a platform section the codemod cannot read or a root `fileOptions.excludedExts` with an element it cannot read (a spread, an identifier, a call; readable platform lists get `"!pdb"`), a section or option it cannot read (a value from a variable, a function call or a condition, or one assigned later, such as `config.mac = …`), a `win.azureSignOptions` or `electronDownload` object with a spread, method or computed key, or an Azure extra key whose value is not a literal, and an object that a spread may set the moved options in.

**It prints an advisory** (without changing the config) for runtime defaults and behavior changes you should check: an `nsis-web` target ([`disableWebInstaller`](./v27-runtime-changes.md#disablewebinstaller-defaults-to-true)), `nsis.perMachine` or `nsisWeb.perMachine` set to `true` ([per-machine NSIS updates](./v27-runtime-changes.md#nsis-per-machine-builds-set-isadminrightsrequired)), a custom `win.sign.sign` hook without `win.sign.publisherName`, unless `win.verifyUpdateCodeSignature` is `false` ([publisher name](./v27-build-changes.md#windows-publishername-is-validated-against-the-signing-certificate)), a `win.sign.publisherName` entry that is not a distinguished name, e.g. a bare name ([publisher name DN](./v27-build-changes.md#windows-publishername-must-be-a-distinguished-name)), `win.sign: false` / `null` or `win.sign.publisherName: null`, unless `win.verifyUpdateCodeSignature` is `false` ([missing publisher name](./v27-build-changes.md#missing-publishername-fails-update-verification)), a `generic` publish configuration whose `url` has a query string ([update credentials](./v27-runtime-changes.md#update-credentials-stay-on-the-feeds-origin)), a publish feed over plain `http` to a host that is not loopback: a `generic` or `custom` `url`, a `github` `protocol: "http"` or an `s3` `endpoint` without `accelerate` ([update requests require https](./v27-runtime-changes.md#update-requests-require-https)), a GitHub `tagNamePrefix: ""` ([an empty `tagNamePrefix` is honored](./v27-config-changes.md#githuboptions-gitlaboptions-vprefixedtagname)), `forceCodeSigning` ([`forceCodeSigning` covers notarization and update manifests](./v27-build-changes.md#forcecodesigning-covers-notarization-and-update-manifests)), `mac.notarize: true` ([`mac.notarize: true` requires notarization credentials](./v27-build-changes.md#mac-notarize-true-requires-credentials)), a `fileOptions.files` pattern that names `.pdb` files ([`includePdb` → `fileOptions.excludedExts`](./v27-config-changes.md#includepdb-fileoptionsexcludedexts)), and a `mac`, `mas` or `masDev` build whose `sign` (merged `mac` → `mas` → `masDev`) names no `entitlements` or no `entitlementsInherit` file, where the app or its nested code gets the default entitlements unless `build/entitlements.mac.plist` / `build/entitlements.mac.inherit.plist` (the `.mas.` files for a MAS build) exist ([tightened default entitlements](./v27-runtime-changes.md#macos-default-entitlements-tightened)).

**It does not touch** anything outside the config: CLI flags, environment variables, custom NSIS scripts, Linux maintainer scripts, app code using the electron-updater API, plugins using `PlatformPackager`, or the config files your config `extends` (it names those that have v26 options to rewrite). Every change on the Build, Runtime and Developer pages is a manual step.

---

## Upgrading from a v27 prerelease {#upgrading-from-a-v27-prerelease}

The other pages of this section compare electron-builder 27.0.0 and electron-updater 7.0.0 with electron-builder 26 and electron-updater 6. If your project was built with a v27 prerelease (`27.0.0-alpha.*`), or your installed apps run an electron-updater 7 prerelease (`7.0.0-alpha.*`), the changes on those pages apply to you wherever your prerelease predates them. The notes below cover what differs between the prereleases and 27.0.0 / 7.0.0. Run `electron-builder migrate-schema` again after you upgrade: it also rewrites the prerelease-only settings below.

| Change | Affects | Action |
|---|---|---|
| [`toolsets.linuxToolsMac` replaced by `toolsets.archive`](./v27-config-changes.md#toolsetslinuxtoolsmac-replaced-by-toolsetsarchive) | Configs written for 27.0.0-alpha.0 to alpha.14 | `migrate-schema` removes the key; set `toolsets.archive` only to pin a version, use a custom bundle or the host's tools |
| [`toolsets.appimage` `"1.2.0"` withdrawn](#prerelease-appimage-1-2-0) | A `"1.2.0"` pin (the default of 27.0.0-alpha.14) | `migrate-schema` rewrites it to `"1.2.1"` |
| `PUBLISH_FOR_PULL_REQUEST` publishes a pull-request build only when it is `true` | Pipelines written for 27.0.0-alpha.0 to alpha.18 that set it to `1` to publish pull-request builds | Set it to `true` to publish pull-request builds |
| `SNAP_DESTRUCTIVE_MODE` runs a legacy snap build in destructive mode only when it is `true` | Pipelines written for 27.0.0-alpha.0 to alpha.18 that set it to `1` | Set it to `true` |
| [A `stagingPercentage` such as `"10%"` is read as a percentage](./v27-runtime-changes.md#staging-percentage-strings) | Installs on electron-updater 7.0.0-alpha.8 to alpha.17, which offered such a value to every user | Write `stagingPercentage` as a plain number, such as `stagingPercentage: 10` |
| [Mac App Store apps: a custom signer and a `sign` object replace each other](./v27-runtime-changes.md#mas-custom-sign) | Configs written for 27.0.0-alpha.3 to alpha.18 that set a custom signing function in `mac`, `mas` or `masDev` and a `sign` object in another of them | Set the function in the `sign` of each section whose apps it should sign |
| [electron-updater 7.0.0-alpha.0 to alpha.12 cannot read binary block maps](#prerelease-binary-block-map) | Apps that ship one of them | Upgrade electron-updater (7.0.0-alpha.13 and later read the binary map), or set `blockmap` to `"v2"` |
| [The first update after a block map format switch](#prerelease-block-map-format-switch) | Installs on electron-updater 7.0.0-alpha.0 to alpha.13 | None: that one update is downloaded in full |
| [Signed manifests that set `allowCatalogSignature` or `files[].blockMapUrl`](#prerelease-signed-manifest-fields) | Installs on electron-updater 7.0.0-alpha.8 to alpha.11 with an update key | Publish such a release once those installs have updated |
| [Windows update verification](#prerelease-windows-update-verification) | Installs on electron-updater 7.0.0-alpha.8 to alpha.11 that verify updates with PowerShell, on machines where it runs in Constrained Language Mode | Reinstall the app on those machines |
| [An update deferred with `waitUntilNextLaunch` installs at the next launch](#prerelease-wait-until-next-launch) | Apps written for electron-updater 7.0.0-alpha.5 to alpha.13 | Set `autoInstallEvent = "manual"` to install it at a moment the app controls |
| [`verifyInstallerSignatureOnLaunch` returns a result object](#prerelease-verify-installer-signature-on-launch) | Updater subclasses written for electron-updater 7.0.0-alpha.5 to alpha.8 | Return `{ response: "success" }`, not `null` |
| `HttpExecutor.sensitiveHeaderNames` and `HttpExecutor.removeCrossOriginSensitiveHeaders` removed | Custom publishers and providers written for builder-util-runtime 10.0.0-alpha.9 to alpha.13 (electron-builder 27.0.0-alpha.10 to alpha.14, electron-updater 7.0.0-alpha.9 to alpha.13) | Pass a `CrossOriginHeaderPolicy` to the `HttpExecutor` constructor, or call `HttpExecutor.crossOriginHeaders` ([cross-origin header policy](./v27-developer-changes.md#builder-util-runtime-cross-origin-headers)) |
| [Reading `_verifyUpdateCodeSignature` returns the electron-updater 6 contract](#prerelease-verify-update-code-signature-read) | `NsisUpdater` subclasses written for electron-updater 7.0.0-alpha.9 to alpha.17 that read `this._verifyUpdateCodeSignature` and expect `{ response }` | Read `this._verifyUpdateFileAuthenticodeSignature` |

### `toolsets.appimage` `"1.2.0"` withdrawn {#prerelease-appimage-1-2-0}

The `appimage` `"1.2.0"` bundle, the default of 27.0.0-alpha.14, was withdrawn because it was missing license files, and a `"1.2.0"` pin fails as an unknown version. `"1.2.1"` is its license-corrected re-release, so use `"1.2.1"` or `"latest"`. `migrate-schema` rewrites `"toolsets": { "appimage": "1.2.0" }` to `"toolsets": { "appimage": "1.2.1" }`.

### electron-updater 7.0.0-alpha.0 to alpha.12 cannot read binary block maps {#prerelease-binary-block-map}

Where the build writes binary `.blockmap` files (an NSIS installer, a macOS zip), it fails when the app's electron-updater (in `dependencies`, or bundled from `devDependencies` or the development package.json) is 7.0.0-alpha.0 to 7.0.0-alpha.12, which cannot read the binary map. Upgrade electron-updater (7.0.0-alpha.13 and later read it), or set `blockmap` to `"v2"`. See [Block map format follows `electronUpdaterCompatibility`](./v27-build-changes.md#block-map-format-follows-electronupdatercompatibility).

### The first update after a block map format switch {#prerelease-block-map-format-switch}

Installs on electron-updater 7.0.0-alpha.14 and later compare a cached block map of one format with the new map of the other. So switching formats between two releases (raising `electronUpdaterCompatibility` to `>=7` in an app that wrote `"v2"` maps, or going back to `"blockmap": "v2"`) does not cost a full download. Installs on electron-updater 7.0.0-alpha.0 to alpha.13 download the first update after a format switch in full. See [Differential updates](../features/auto-update.md#differential-updates-blockmap).

### Signed manifests that set `allowCatalogSignature` or `files[].blockMapUrl` {#prerelease-signed-manifest-fields}

Installs on electron-updater 7.0.0-alpha.8 to alpha.11 with an update key configured reject a signed manifest that sets `allowCatalogSignature: true` (`ERR_UPDATER_MANIFEST_SIGNATURE_INVALID`), and 7.0.0-alpha.8 treats a signed `files[].blockMapUrl` the same way. Publish a release built with `win.allowCatalogSignature: true`, or one whose manifest has a `blockMapUrl`, only once those installs have updated. A manifest without `allowCatalogSignature: true` and without `blockMapUrl` has the signed payload those installs verify.

### Windows update verification {#prerelease-windows-update-verification}

electron-updater 7.0.0-alpha.8 to alpha.11 rejected every update where PowerShell runs in Constrained Language Mode (AppLocker / WDAC script enforcement), because their verification script assigned an output encoding, which that mode forbids. On such machines, their installs that verify updates with PowerShell install no update, 7.0.0 included: reinstall the app there. The verification script of 7.0.0 assigns none. Where PowerShell may be blocked, see [Windows update signature verification fails closed](./v27-runtime-changes.md#windows-update-signature-verification-fails-closed).

### An update deferred with `waitUntilNextLaunch` installs at the next launch {#prerelease-wait-until-next-launch}

electron-updater 7.0.0-alpha.5 to alpha.13 installed an update deferred with `quitAndInstall({ waitUntilNextLaunch: true })` at the next launch only with `autoInstallEvent: "onNextLaunch"`; otherwise it stayed pending until the app called `installPendingUpdateIfAvailable()`. From 7.0.0-alpha.14 the next launch installs it by itself, right after the app's own `ready` handlers have run, with any `autoInstallEvent` but `"manual"`. The install quits the app, so a call made after an `await` or a dialog does not run first. To keep installing the update at a moment your app controls on Windows and Linux, set `autoUpdater.autoInstallEvent = "manual"` before the app is `ready` or synchronously in a `ready` handler, then call `installPendingUpdateIfAvailable()`. See [`quitAndInstall` takes an options object](./v27-runtime-changes.md#quitandinstall-takes-an-options-object).

### `verifyInstallerSignatureOnLaunch` returns a result object {#prerelease-verify-installer-signature-on-launch}

The protected `BaseUpdater.verifyInstallerSignatureOnLaunch` is new in electron-updater 7. From 7.0.0-alpha.9 it returns `Promise<VerifyUpdateFileResult>`: an override that resolves `null` to mean "verified" is read as a verification failure and blocks every install on next launch. Return `{ response: "success" }`, or `{ response: "failure", message }`.

### Reading `_verifyUpdateCodeSignature` returns the electron-updater 6 contract {#prerelease-verify-update-code-signature-read}

In electron-updater 7.0.0-alpha.9 to alpha.17, reading the protected `_verifyUpdateCodeSignature` of `NsisUpdater` returned the `_verifyUpdateFileAuthenticodeSignature` function, which resolves `{ response }`. In 7.0.0, as in electron-updater 6, it returns a function that resolves `null` when the file is verified, else the failure message. The read logs a warning once per updater instance. A function assigned to `_verifyUpdateCodeSignature` (or `verifyUpdateCodeSignature`) that resolves `{ response: "success" }` after the function read from it resolved a failure message rejects the update, so a wrapper that reads `response` from that message cannot accept a file whose signature check failed. A subclass that needs the result object reads `this._verifyUpdateFileAuthenticodeSignature`. See [`verifyUpdateCodeSignature` renamed to `verifyUpdateFileAuthenticodeSignature`](./v27-runtime-changes.md#verifyupdatecodesignature-renamed-to-verifyupdatefileauthenticodesignature).
