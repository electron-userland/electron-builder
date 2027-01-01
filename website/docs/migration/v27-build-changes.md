---
title: "v27 Build & Publish Changes"
sidebar_label: "Build & Publish"
---

# v27 Build & Publish Changes

What the build machine and CI need, what the build now validates or rejects, and how publishing and update metadata changed. Part of the [v27 Breaking Changes](./v27-breaking-changes.md) reference.

**How you'll find out:** most changes on this page **fail the build** or **warn** with a link to their section. Each entry starts with a **How you'll find out** line. The ones marked **Silent** or **Info log only** won't stop or warn you, so read those. Changes that fail the build only when publishing (signing keys, S3 credentials, feed conflicts) need a **publishing** build to surface (the signing-key checks also fail a build with `forceCodeSigning`).

:::info[Toolsets now default to the newest bundle ("latest")]
In v27 every `toolsets.*` property defaults to **`"latest"`**: an **unset** property and the literal `"latest"` both resolve to the **newest published bundle** for that toolset. No config change is required, but the effective defaults moved. The one most likely to affect you: **`wine` → `"system"`**, the host-installed Wine (started by absolute path from its install locations or [`toolsets.executables.wine`](../toolsets.md#executables), never from `PATH`), so **a macOS build needs Wine on the host** (`brew install --cask wine-stable`) **for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing**; AppX/MSIX and certificate-store signing need a Parallels Windows VM. `nsis`, `portable` and the archive targets build without Wine unless the NSIS uninstaller has to be written by running the installer, which runs in a Parallels Windows VM when there is one, else with Wine. Pin `winCodeSign`, `nsis`, `appimage`, `wine` or `wix` to `"0.0.0"` for a legacy bundle. Full breakdown in [Toolset defaults resolve to `"latest"`](#toolset-defaults-resolve-to-latest-newest-bundle).
:::

## At a glance {#at-a-glance}

| Change | Announced | Action required |
|--------|---|----------------|
| [Node.js >=22.12.0 required](#nodejs-22120-required) | Fails build | Update your runtime and CI Node version |
| [Implicit `--publish` removed](#implicit-publish-removed) | Warns | Pass `--publish` explicitly |
| [`--em.build` / `--em.directories` CLI flags removed](#removed-flags-embuild-emdirectories) | Fails build | Use `-c` / `-c.directories` |
| [Docker images moved to `ghcr.io/electron-userland/builder`](#docker-images-moved-to-ghcr) | Silent | Replace `electronuserland/builder` with `ghcr.io/electron-userland/builder` in `docker run`, `FROM` and CI; the Docker Hub images get no more updates. A dated tag (`-MM.YY`) becomes a versioned one (`-<version>`) |
| [Toolset defaults resolve to `"latest"`](#toolset-defaults-resolve-to-latest-newest-bundle) | Info log | No action; pin `winCodeSign`, `nsis`, `appimage`, `wine` or `wix` to `"0.0.0"` for a legacy bundle. **Wine is the host install**: a macOS build needs Wine for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing, and AppX/MSIX and certificate-store signing need a Parallels Windows VM |
| [RPM builds use a bundled `rpmbuild`](#rpm-builds-use-a-bundled-rpmbuild) | Info log | Intel macOS and 32-bit Linux still need `rpmbuild` installed |
| [Azure Trusted Signing `/dlib` is the default](#azure-trusted-signing-signtool-dlib-is-the-default) | Info log | Pin `winCodeSign` below `1.3.0` only to force the legacy PowerShell path |
| [Toolset env-var overrides removed](#toolset-env-var-overrides-removed) | Fails build / warns | Replace `APPIMAGE_TOOLS_PATH`, `ELECTRON_BUILDER_NSIS_DIR`, `USE_SYSTEM_WINE`, … with `toolsets.X: { url, checksum }` — most of them fail the build; `MKSQUASHFS_PATH`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH` and `ELECTRON_BUILDER_WINDOWS_KITS_PATH` only warn |
| [Host programs are started from their install locations, never from `PATH`](#host-programs-absolute-paths) | Fails build | Install the tool in its default location or set `toolsets.executables.<name>` to its `file://` URI |
| [`CI_BUILD_TAG` env var removed](#ci_build_tag-environment-variable) | Warns, then fails | Use `CI_COMMIT_TAG` |
| [`ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` renamed](#electron_builder_binaries_allow_http-renamed) | Warns | Set `ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP=true`; the old name has no effect |
| [`node_modules` arch/os-filtered (except macOS `universal`)](#node_modules-are-now-archos-filtered-on-every-build) | Info log | Awareness — packages whose `cpu`/`os` mismatch the target are excluded |
| [Redundant production `dependencies` excluded, not rejected](#redundant-production-dependencies-are-excluded-not-rejected) | Info log / warns | `electron`/`electron-builder` are excluded from the copied `node_modules` (was a hard error); tune the set via `ignoredProductionDependencies`. If you set `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` (removed) to bundle `electron-builder`, override the list instead; `electron-prebuilt`/`electron-rebuild` no longer error and now ship if declared — remove them from `dependencies` |
| [`allowMissingDependencies` now fails the build](#allowmissingdependencies-now-fails-the-build) | Fails build | A missing production dependency is a hard error; set `allowMissingDependencies: true` to restore v26 warn-only behavior |
| [Dependency names are validated](#dependency-names-are-validated) | Fails build | Only if a `package.json` lists a dependency key that is not one folder name or `@scope/name`: correct or remove the key the error names, or, when the error names a dependency, update or replace that dependency |
| [Native binaries are verified against the target](#native-binaries-are-verified-against-the-target) | Fails build | A `.node` addon built for another platform/arch now fails the build; set `nativeModules.verifyNativeBinaries: "warn"` (or `false`) to package anyway |
| [`extraFiles` / `extraResources` `to` is validated](#extrafiles--extraresources-destinations-are-validated) | Fails build | An absolute `to`, or one escaping the output dir, now throws |
| [`files` destinations stay inside `app.asar`](#files-destinations-stay-inside-app-asar) | Fails build | Only with asar, for a `fileOptions.files` `to` that leads out of the app directory: keep it inside, or copy those files with `extraResources` |
| [Platform `files` are merged with the root ones](#platform-files-are-merged-with-the-root-ones) | Warns | Only with app directory patterns in both `fileOptions.files` and a platform section (e.g. `mac.fileOptions.files`): the default exclusions and the platform's `!` patterns now apply to the root patterns too. Name a default-excluded file the app needs in `fileOptions.files` |
| [Output directory in a two-package structure](#output-directory-in-a-two-package-structure) | Warns | Only when the app directory is not the project directory: the output directory is excluded where it is, and `app/dist` is no longer excluded because the output directory is `dist` |
| [Packaged files and symlinks are checked by their real path](#packaged-files-and-symlinks-are-checked-by-real-path) | Fails build | Only for an `npm link`, a `file:` dependency outside the workspace or a symlink that leaves the app: add the package to the workspace, replace the symlink with a copy, or allow it with `fileOptions.allowExternalLinks` |
| [`asar.ordering` is now applied](#asar-ordering-is-now-applied) | Warns; missing file fails | v26 ignored the option; v27 packs the listed files first and fails when the file is missing. Remove the option to keep the dependencies-first layout |
| [`createTargets(…, "all")` expands to x64 + arm64; 32-bit fails fast on Electron 44+](#arch-all-now-expands-to-x64-and-arm64-32-bit-fails-fast-on-electron-44) | Warns / fails | `createTargets(…, "all")` drops `ia32` — request `ia32` explicitly; ia32/armv7l require `electronVersion` <= 43.x |
| [MSI: `arm64` with the legacy WiX bundle fails](#msi-arm64-requires-wix-3) | Fails build | Only with `toolsets.wix: "0.0.0"` and an `arm64` `msi` or `msiWrapped` target: remove the pin (or set `"latest"`) to build a native arm64 MSI with WiX 3.14.1, or build that target for `x64` only |
| [macOS `productName`/`executableName` validated, not silently sanitized](#macos-productname-and-executablename-are-validated-not-sanitized) | Fails build | A name needing filename sanitization now throws — pick a name that needs none |
| [The macOS `.app` bundle name is not NFD-normalized](#macos-productname-and-executablename-are-validated-not-sanitized) | Warns | Update tooling that matches the normalized on-disk bundle filename |
| [NSIS: per-machine arm64 installations go to `Program Files` on Windows on ARM](#nsis-arm64-per-machine-program-files) | Warns | Only for an `arm64` installer without `x64` that can install per machine: a new per-machine installation on Windows on ARM goes to `Program Files` instead of `Program Files (x86)`, existing ones keep their folder. Update anything that expects the old folder, or pass `/D=<folder>` to the installer |
| [pkg: bundle scripts are registered by exact name](#pkg-bundle-scripts) | Warns | Only for a `pkg` scripts directory where v26 registered a file other than `preinstall.<ext>`/`postinstall.<ext>` as the bundle script: a file named exactly `preinstall`/`postinstall` now runs once, as the package script (no action needed); rename a helper to `postinstall.<ext>` or call it from your script |
| [Windows `publisherName` validated against the certificate](#windows-publishername-is-validated-against-the-signing-certificate) | Fails build | Update `publisherName` after a certificate rotation, or drop it. Custom `win.sign.sign` hooks (even with a certificate configured) and certificates without a CN now **require** it when `app-update.yml` is written (or set `win.verifyUpdateCodeSignature: false` if your updates are not Authenticode-signed) |
| [Windows `publisherName` must be a distinguished name](#windows-publishername-must-be-a-distinguished-name) | Fails build, advisory | Set every `win.sign.publisherName` entry to a distinguished name (e.g. `"CN=My Company, O=My Company, C=US"`) — a bare name now **fails the build**, and electron-updater 7 never matches it. Without `publisherName`, the build now writes `CN=<common name>` of the certificate (a DN) instead of the bare Common Name |
| [Quotes in a Windows `publisherName` value](#windows-publishername-value-syntax) | Fails build | Only if a pinned value holds a quote: write it as the certificate subject shows it (`CN="Acme ""Corp"""`; `CN=Acme Corp` does not match), or remove `publisherName` to let the build derive it |
| [A missing Windows `publisherName` fails update verification](#missing-publishername-fails-update-verification) | Fails build, advisory | A Windows build that writes `app-update.yml` without a `publisherName` (`win.sign: false` / `null`, no certificate, `publisherName: null`) now **fails the build**, and electron-updater 7 rejects updates whose `app-update.yml` has none. Sign the build, set `win.sign.publisherName`, or set `win.verifyUpdateCodeSignature: false` (the only opt-out of the build failure; at runtime, `autoUpdater.publisherName` verifies such updates) |
| [`ELECTRON_BUILDER_OFFLINE=1` skips the Windows signing timestamp](#electron_builder_offline-skips-the-signing-timestamp) | Warns | Only if you set `ELECTRON_BUILDER_OFFLINE=1`: unset it for release builds, or keep it to sign without a timestamp server |
| [`CSC_FOR_PULL_REQUEST` signs a pull-request build only when it is `true`](#csc-for-pull-request-true) | Warns; with `forceCodeSigning`, fails build | Only if a pipeline sets `CSC_FOR_PULL_REQUEST` to `1` or an empty value to sign pull-request builds: set it to `true` |
| [`forceCodeSigning` covers notarization and update manifests](#forcecodesigning-covers-notarization-and-update-manifests) | Fails build (with `forceCodeSigning`) | Provide notarization credentials and the update-manifest signing key wherever `forceCodeSigning` is set, or opt out explicitly (`mac.notarize: false`, `updateManifest: false`); pass `-c.forceCodeSigning=false` to pull-request and local builds that cannot sign |
| [`mac.notarize: true` requires notarization credentials](#mac-notarize-true-requires-credentials) | Fails build (with `notarize: true`) | Only if you set `mac.notarize: true`: set the notarization credentials, or leave `notarize` unset to notarize only when they are set |
| [macOS signing requires `mac.sign.allowedCredentials`](#csc-identity-auto-discovery) | Fails build (with `CSC_LINK`, `CSC_KEYCHAIN`, a named identity, MAS or `forceCodeSigning`); otherwise warns | List the identity sources to sign with in `mac.sign.allowedCredentials`, e.g. `["CSC_LINK"]` on CI, or `["keychainSearchList"]` for the keychains of a local machine |
| [The macOS `.pkg` installer is signed with `pkg.identity`](#pkg-installer-identity) | Warns | Only if `mac.sign.identity` names the identity and `pkg.identity` is unset: set `pkg.identity` to the same name |
| [Base64 certificate values must be standard base64](#csc-link-standard-base64) | Fails build | Remove surrounding quotes and re-encode the certificate on one line |
| [Azure Trusted Signing requires `allowedCredentials`](#azure-trusted-signing-allowed-credentials) | Fails build (with `type: "azure"`) | List the credential types to sign with in `win.sign.allowedCredentials`, e.g. `["EnvironmentCredential"]` for the `AZURE_*` variables |
| [Signed update manifests are required](#signed-update-manifests-are-required) | Fails when publishing (or with `forceCodeSigning`) | Generate a key with `electron-builder create-update-key` and set `ELECTRON_BUILDER_UPDATE_SIGN_KEY` to the base64-encoded PEM file, or set `updateManifest: false` to keep publishing unsigned manifests |
| [Signing key must be in `updateManifest.publicKey`](#signing-key-must-be-in-updatemanifestpublickey) | Fails when publishing (or with `forceCodeSigning`) | Only if you set `updateManifest.publicKey`: list a key the build signs with, or set `updateManifest.allowSigningKeyOutsideTrustList: true` for a deliberate cutover release |
| [`app-update.yml` feed follows the update-writing targets](#app-updateyml-feed-follows-the-update-writing-targets) | Warns (conflicts fail when publishing) | Only with target-level `publish` (e.g. `nsis.publish`), targets of one app with different feeds, or a first provider with `publishAutoUpdate: false`: check which feed installs will poll |
| [Suffixed channels expand to lower channels](#suffixed-update-channels-now-expand-to-lower-channels) | Warns | Only with `generateUpdatesFilesForAllChannels`: a `beta-*`/`latest-*` channel now writes 2–3 yml files instead of 1 |
| [`latest*.yml` drops legacy top-level `path`/`sha512`](#latestyml-drops-legacy-top-level-pathsha512) | Silent | None for electron-updater >=2.16 (all modern clients); set `electronUpdaterCompatibility` to a legacy-inclusive range only if you still ship apps embedding electron-updater 1.x–2.15 |
| [Block map format follows `electronUpdaterCompatibility` (default `>=7`)](#block-map-format-follows-electronupdatercompatibility) | Fails build / warns | Apps on electron-updater 6 fail the build: upgrade electron-updater to 7, or set `electronUpdaterCompatibility` to a range that includes them (e.g. `">=6"`), which keeps the JSON `.blockmap` and warns. Installs still on electron-updater 6 download the first release with a binary map in full once |
| [S3 publishing requires an explicit `awsCredentials.source`](#s3-publishing-requires-an-explicit-awscredentialssource) | Fails at publish | Add `awsCredentials: { source: "env" }` (for `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`), `{ source: "profile", profile: "<name>" }` (for `AWS_PROFILE` / `~/.aws` / SSO) or `{ source: "sso-role-chain", profile: "<name>" }` (for a role assumed from an SSO `source_profile`) |
| [Snap Store publishing and remote builds require `snapcraft.allowedCredentials`](#snap-store-credentials) | Fails at publish / remote build | List the credential sources to authenticate with in `snapcraft.allowedCredentials`, e.g. `["SNAP_CSC_LINK"]`, or `["snapcraftLogin"]` for the `snapcraft login` session |
| [Bitbucket Cloud publishing: token without username → Bearer auth](#bitbucket-cloud-publishing-token-without-username-uses-bearer-auth) | Warns at publish | Set `BITBUCKET_USERNAME` if your token is an app password / API token |
| [`github.host` / `gitlab.host` / `keygen.host` must be a host name](#publish-host-must-be-a-host-name) | Fails at publish | Remove user info, a query or a fragment from `host`, and a path from `github.host` / `keygen.host`; write an internationalized host name in punycode |
| [`electron-builder publish` exits with code 1 when publishing fails](#publish-command-exits-with-code-1) | Fails at publish, warns | Only if a pipeline relied on exit code 0 after a failed publish: fix the failure, or let that step fail without stopping the pipeline |
| [`squirrelWindows.remoteReleases` uses `GH_TOKEN` / `GITHUB_TOKEN` only for github.com](#squirrel-remote-releases-token) | Warns; a private repository then fails | Only for a `remoteReleases` repository that needs a token and is not on github.com (GitHub Enterprise): set `squirrelWindows.remoteToken` |
| [Flatpak target requires `flatpak` >= 1.12.4 and `flatpak-builder` >= 1.2.2](#flatpak-tooling-requirements) | Fails build | Only for tools older than the stock packages of Ubuntu 22.04 and Debian 12: update them (the `ghcr.io/electron-userland/builder` images include them; of the old Docker Hub ones, those with a date tag newer than `-05.26` too, those up to `-05.26` none); replace `DEBUG=@malept/flatpak-bundler` with `DEBUG=electron-builder` |
| [Flatpak `runtimeVersion` / `baseVersion` default to `26.08`](#flatpak-tooling-requirements) | Warns | A build that sets neither is built for the `26.08` runtime and installs the three `26.08` refs (about 3.2 GB) on the build machine if they are missing — install them in images and on offline machines that held the `20.08` ones. Set both to `"20.08"` to keep the previous, end-of-life runtime |
| [Flatpak `files` and `symlinks` must stay inside the app](#flatpak-tooling-requirements) | Fails build | A `flatpak.files` destination or `flatpak.symlinks` link that leaves the app prefix with `..`, or a directory in `flatpak.files` copied onto a symlink to a directory, now fails the build |

---

## Node.js & CLI {#nodejs-cli}

### Node.js >=22.12.0 required {#nodejs-22120-required}

**How you'll find out:** **Fails the build.** The `electron-builder` and `install-app-deps` commands refuse to start on an older Node.js and link here; the `build()` API does not check the version.

v27 requires **Node.js 22.12.0 or later**. This is the version where Node's [`require(esm)`](https://nodejs.org/en/blog/release/v22.12.0) support was stabilized (no flags needed), which allows both CJS and ESM consumers to use these packages without any code changes.

```json
{
  "engines": {
    "node": ">=22.12.0"
  }
}
```

See the walkthrough for [updating your runtime, CI, and Docker images](./v26-to-v27.md#step-2-update-nodejs).

### Implicit `--publish` removed {#implicit-publish-removed}

**How you'll find out:** **Warns at build start** when the build has a publish provider (a `publish` configuration other than `generic`, a token variable such as `GH_TOKEN`, or a snap target) but no publish policy, and a CI tag is set, the build runs as an npm script named `release`, or it runs on CI with a GitHub or Bitbucket provider: the builds that electron-builder 26 published. A `publish` key set to a policy name (`"always"`, `"onTag"`, `"onTagOrDraft"`, `"never"`) fails the build. Both messages link here.

Publishing happens only when a publish policy is given: pass `--publish <always|onTag|onTagOrDraft|never>` explicitly in your release scripts, or, when you call the `build()` API, pass the policy as its `publish` option (`build({ publish: "always", config })`). CI tag environment variables, git tags and npm lifecycle events do not set a policy. The `publish` key of the build configuration lists where to publish; it never starts publishing.

### Implicit publish on `npm run release` removed

**How you'll find out:** **Warns at build start**, with a link to [Implicit `--publish` removed](#implicit-publish-removed), when an npm script named `release` runs a build that has a publish provider (a `publish` configuration other than `generic`, a token variable such as `GH_TOKEN`, or a snap target) but no publish policy.

Naming your npm/yarn/pnpm script `release` (e.g. `npm run release`) does not turn publishing on. Publish explicitly: pass a `--publish` flag (`--publish always`, `--publish onTag`, `--publish onTagOrDraft`), or, when you call the `build()` API, pass the policy as its `publish` option. The `publish` key of the build configuration lists where to publish; it never starts publishing.

### Removed flags: `--em.build`, `--em.directories` {#removed-flags-embuild-emdirectories}

**How you'll find out:** **Fails the build.** On the command line, a literal `--em.build` / `--em.directories` flag fails as an unknown argument (`Unknown argument: em`, printed after the CLI help), as it did in v26, and the message does not link here. A `build` or `directories` key under `extraMetadata` fails the build, as it did in v26, and an `em` option passed to the `build()` API fails too; both errors link here.

The `--em` (`--extraMetadata`) command-line option was removed in electron-builder v20.0.0. A `build` or `directories` key under `extraMetadata`, which is what these flags used to set, fails the build, as in v26, whether it comes from the command line (`-c.extraMetadata.build…`) or from your config file. `extraMetadata` only changes the packaged app's `package.json`, so those keys do not configure the build: `build` is stripped from it and `directories` is shipped in it. Other `extraMetadata` keys are unaffected.

| Removed flag | Replacement |
|---|---|
| `--em.build` | `-c` (pass build config inline) |
| `--em.directories` | `-c.directories` |

### Docker images moved to `ghcr.io/electron-userland/builder` {#docker-images-moved-to-ghcr}

**How you'll find out:** **Silent.** electron-builder does not pull the images itself, so nothing warns: your `docker run` commands, `FROM` lines and CI keep using the old images, which no longer get updates.

electron-builder's [Docker images](../features/multi-platform-build.md#provided-docker-images) are published to the GitHub Container Registry as `ghcr.io/electron-userland/builder`, with the same moving tags (`latest`, `22`, `24`, `wine`, `wine-mono`, `wine-chrome`, `<node>-wine`, …). The Docker Hub repository `electronuserland/builder` is no longer updated. Its images can still be pulled, but get no Node.js, Wine or security updates, and the repository will be archived and then deleted.

```diff
- FROM electronuserland/builder:wine
+ FROM ghcr.io/electron-userland/builder:wine
```

The dated tags (`<tag>-MM.YY`, e.g. `22-wine-mono-10.26`) are gone: each image is tagged with the version of the images (`<tag>-<version>`, e.g. `22-wine-mono-27.0.0`; the [images' changelog](https://github.com/electron-userland/electron-builder/blob/master/docker/CHANGELOG.md) lists the versions). A versioned tag is immutable — it is never pushed again — so pin one, or a digest, where you pinned a dated tag. `latest`, `wine`, `wine-mono` and `wine-chrome` have no versioned tag: pin `24`, `24-wine`, … with a version instead.

The images are public: no login is needed to pull them. Each one has a signed build provenance attestation, which `gh attestation verify oci://ghcr.io/electron-userland/builder:<tag> --owner electron-userland` checks.

---

## Toolsets & environment variables {#toolsets-environment-variables}

### Toolset defaults resolve to `"latest"` (newest bundle) {#toolset-defaults-resolve-to-latest-newest-bundle}

**How you'll find out:** **Info log only.** The build logs which toolset version it uses, with a link here, but not that the default changed. Without Wine installed, a macOS build that needs it fails with an error that lists the locations tried (see [Host programs](#host-programs-absolute-paths)). An `msiProjectCreated` hook that adds a WiX 4 namespace fails the MSI build with an error that links here.

In v27 every `toolsets.*` property defaults to **`"latest"`** — an unset property or the literal `"latest"` resolves to the **newest published bundle** for that toolset. (In v26 an unset or `null` toolset resolved to the legacy `"0.0.0"` bundle, so pin `"0.0.0"` if you need to stay on it.) A `null` value and the retired `appimage` pin `"1.0.2"` are config changes: see [`toolsets.*: null` rejected](./v27-config-changes.md#toolsets-null-rejected).

| Toolset | v26 default | v27 `"latest"` resolves to | What the upgrade entails |
|---------|-------------|----------------------------|--------------------------|
| `wine` | `0.0.0` (Wine 4.0.1, macOS only) | `system` | Host-installed Wine, on macOS and Linux, started by absolute path from its install locations or [`toolsets.executables.wine`](../toolsets.md#executables), never from `PATH`. **A macOS build needs a host Wine for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing** — see the note below. On macOS a `"1.0.1"` pin downloads the Wine 11.0 bundle, which ships no PE builtins and cannot run Windows tools on its own. On Linux a version pin selects no bundle and the host Wine is used (electron-builder 26 downloaded the Linux Wine 11.0 bundle for `"1.0.1"`). To use a Wine bundle on Linux, set `toolsets.wine` to a `ToolsetCustom` object |
| `winCodeSign` | `0.0.0` (winCodeSign 2.6.0) | `1.3.3` | Windows Kits 10.0.26100.0; `osslsigncode` 2.14 + native arm64; bundles the Azure Trusted Signing `dlib` + .NET 8 runtime |
| `appimage` | `0.0.0` (FUSE2 runtime) | `1.2.1` | Static FUSE3-compatible runtime (runs without a host FUSE install); adds `unsquashfs` support; statically linked zstd, so Linux and macOS hosts build identical images; no default `--no-sandbox` launch argument |
| `nsis` | `0.0.0` (NSIS 3.0.4.1, split bundle) | `2.0.4` | NSIS 3.13 compiled from source; unified single-archive bundle; entrypoint scripts auto-set `NSISDIR`; a second, log-enabled bundle is picked when `installerDebugLogging` is on |
| `fpm` | *(fixed: `fpm@2.1.4`, FPM 1.17.0 / Ruby 3.4.3)* | `2.3.1` | FPM 1.18.0 / Ruby 3.4.12; Linux bundles link a static OpenSSL 3.5.9 (FPM 1.17.0 bundles: OpenSSL 1.1.1; same glibc 2.28 floor). Pin `"2.2.1"` for FPM 1.17.0 / Ruby 3.4.3 |
| `icons` | *(fixed: `icons@1.2.3` from 26.16.0; 26.14.0 to 26.15.7 used `icons@1.0.1`, `1.1.0` or `1.2.1`; 26.0.0 to 26.13.1 had no icons toolset and converted icons with app-builder's `icon` command)* | `1.2.3` | The bundle of electron-builder 26.16.0 and later. From the bundle of 26.15.5 to 26.15.7 (`icons@1.2.1`): 16/32 px ICNS entries written as ARGB, no 64 px `icp6` entry. The bundles of 26.14.0 to 26.15.4 (`icons@1.0.1`, `1.1.0`) differ more broadly: see the [icons changelog](https://github.com/electron-userland/electron-builder-binaries/blob/master/packages/icons/CHANGELOG.md) |
| `archive` | *(host tools; the linux-tools-mac bundle on macOS)* | `1.0.0` | New toolset replacing the linux-tools-mac bundle — `xz`, `lzip`, GNU `tar`/`ar`, `bsdtar` and `rpmbuild` (rpm 6.1.0). See [RPM builds use a bundled `rpmbuild`](#rpm-builds-use-a-bundled-rpmbuild) |
| `sevenZip` | `1.0.0` | `1.1.0` | 7-Zip 26.05 |
| `squirrel` | *(electron-winstaller npm package)* | `1.2.1` | New toolset — Squirrel.Windows vendor bundle, replaces the `electron-winstaller` dependency; pinned, checksum-verified 7-Zip 26.05 (native arm64 on arm64 Windows hosts) and `nuget.exe` 7.9.0 |
| `wix` | *(fixed, WiX 4.0.0.5512 preview)*, the `0.0.0` bundle | `2.0.0` | WiX 3.14.1: an `arm64` build gets a native `Arm64` MSI (the preview packaged the arm64 app in an x64 MSI; with `"0.0.0"` an `arm64` MSI build [fails](#msi-arm64-requires-wix-3)). The generated `.wxs` uses the WiX 3 schema, so an `msiProjectCreated` hook that inserts WiX 4-namespace elements needs the WiX 3 namespace (e.g. `http://schemas.microsoft.com/wix/UtilExtension`) or `wix: "0.0.0"`; the build fails with an error naming the namespace otherwise |

**No action required** for most projects: the new bundles replace the legacy ones without configuration changes. Their output differs where the table says so: an AppImage on the FUSE3 runtime gets no default `--no-sandbox` launch argument (see [Linux launcher](./v27-runtime-changes.md#linux-launcher-entrypoint)), installers carry the NSIS 3.13 stubs, and an `arm64` MSI is an `Arm64` package. For `wix`, the x64 and ia32 MSIs keep the upgrade code, install paths and file layout, but are built from a WiX 3 project, and `msiProjectCreated` hooks that edit the project can notice the schema. **`wine` is the exception:** its default is not a bundle at all, so a macOS build needs Wine on the host (`brew install --cask wine-stable`) for the `msi`, `msiWrapped` and `squirrel` targets and Azure Trusted Signing; AppX/MSIX and certificate-store signing need a Parallels Windows VM. `nsis`, `portable` and the archive targets build without Wine unless the NSIS uninstaller has to be written by running the installer, which runs in a Parallels Windows VM when there is one, else with Wine. If you hit a regression in a newer bundle, pin `winCodeSign`, `nsis`, `appimage`, `wine` or `wix` to `"0.0.0"`; the other toolsets take an earlier version where they have one (e.g. `fpm` `"2.2.1"`, `sevenZip` `"1.0.0"`):

```json5
{ "build": { "toolsets": { "winCodeSign": "0.0.0", "nsis": "0.0.0", "appimage": "0.0.0", "wine": "0.0.0", "wix": "0.0.0" } } }
```

This escape hatch is intended as a short-term workaround. Like any toolset version, the `"0.0.0"` alias can be removed in any release, including a minor or patch release (see [Toolsets](../toolsets.md)). An `nsis: "0.0.0"` pin builds installers with the NSIS 3.0.4.1 stubs: see [Legacy NSIS bundle](../toolsets.md#pinning-the-legacy-bundle).

Legacy-base snap template builds (`core18`/`core20`/`core22` with `useTemplateApp`) now pack with the `mksquashfs` from `toolsets.appimage` instead of always using the legacy `"0.0.0"` bundle, so an `appimage: "0.0.0"` pin applies to them too — and its `mksquashfs` supports only `gzip`/`xz`, so snap `compression: "lzo"` (or `linux.compression: "store"`) needs a newer toolset.

### RPM builds use a bundled `rpmbuild` {#rpm-builds-use-a-bundled-rpmbuild}

**How you'll find out:** **Info log only.** The build logs the `archive` toolset version it uses, with a link to [Toolset defaults](#toolset-defaults-resolve-to-latest-newest-bundle), but not that `rpmbuild` changed. The `.rpm` no longer reflects the host rpm's version or macros.

electron-builder 26 ran fpm with the host's `rpmbuild`, `xz`, `tar` and `ar`, and on macOS, for the targets other than `rpm`, with the linux-tools-mac bundle. v27 replaces that bundle with the [`toolsets.archive`](../toolsets.md) toolset, whose `bin/` (`xz`, `lzip`, GNU `tar`/`gtar`, GNU `ar`/`gar`, `bsdtar`, and `rpm`/`rpmbuild` from rpm 6.1.0) goes first on fpm's `PATH` on macOS and Linux. Its `rpmbuild` ignores host and user rpm configuration (`/etc/rpm`, `~/.rpmmacros`) and pins the v4 package format and `_build_id_links none`, so building on Linux, on macOS or in Docker gives the same package. Pass a macro explicitly with `rpm.fpm: ["--rpm-rpmbuild-define=<name> <value>"]`.

The bundle needs glibc 2.28 or newer on Linux x64 and arm64, glibc 2.17 or newer on Linux ia32, and macOS 15 or newer, and does not run on musl (e.g. Alpine); on older or musl hosts, set `toolsets.archive: "system"`. The bundled `rpmbuild` ships for Linux x64 and arm64 and macOS arm64. On **Intel macOS** and **32-bit Linux**, the toolset has no `rpmbuild`, so building `rpm` uses the host `rpmbuild` on `PATH`: install it (`brew install rpm`, `apt-get install rpm`).

### Azure Trusted Signing `signtool /dlib` is the default {#azure-trusted-signing-signtool-dlib-is-the-default}

**How you'll find out:** **Info log only.** Each signed file logs which signing path was used. Falling back to the legacy PowerShell path logs a line that links here.

Azure Trusted Signing (`win.sign: { type: "azure" }`) uses the faster `signtool /dlib` path automatically: the default `winCodeSign` (`"latest"` → `1.3.3`) ships the ATS `dlib` + .NET 8 payload, so no pin is required. To **force the legacy** PowerShell `Invoke-TrustedSigning` path instead (which requires the `TrustedSigning` PS module in the signing environment), pin `winCodeSign` below `1.3.0`:

```json5
{ "build": { "toolsets": { "winCodeSign": "1.2.1" } } } // or "0.0.0" — forces the legacy PowerShell signing path
```

The signer resolves the path from the `winCodeSign` value: unset / `null` / `"latest"` and any explicit version `>= 1.3.0` use `signtool /dlib`; a version below `1.3.0` (no `dlib` in the bundle) uses PowerShell. A `ToolsetCustom` object uses `dlib` from your supplied bundle.

### Toolset env-var overrides removed {#toolset-env-var-overrides-removed}

**How you'll find out:** **Fails the build** for most variables. Five variables only warn (see below). Both the warning and the error link here.

**This is a breaking change if you used env-var toolset overrides.** The following environment variables are **removed** — replace each with a [`ToolsetCustom`](#toolset-env-var-overrides-removed) object on the relevant `toolsets` key:

| Removed env var | Toolset it controlled | Replace with |
|---|---|---|
| `APPIMAGE_TOOLS_PATH` | AppImage build tools (`mksquashfs`, runtime) | `toolsets.appimage` |
| `MKSQUASHFS_PATH` | `mksquashfs` for legacy (core18/20/22) snap builds | `toolsets.appimage` |
| `LINUX_TOOLS_MAC_PATH` | Linux-tools-mac bundle (`ar`, `lzip`, `gtar`) | `toolsets.archive` |
| `CUSTOM_FPM_PATH` | FPM executable | `toolsets.fpm` |
| `ELECTRON_BUILDER_NSIS_DIR` | NSIS compiler bundle directory | `toolsets.nsis` |
| `ELECTRON_BUILDER_NSIS_RESOURCES_DIR` | NSIS resources/plugins directory | `toolsets.nsis` |
| `CUSTOM_NSIS_RESOURCES` | Alternate NSIS resources bundle | `toolsets.nsis` |
| `ELECTRON_BUILDER_WINE_TOOLSET_DIR` | Wine bundle directory | `toolsets.wine` |
| `ELECTRON_BUILDER_7ZIP_PATH` | 7-Zip executable | `toolsets.sevenZip` |
| `ELECTRON_BUILDER_ICONS_TOOLSET_DIR` | Icon-conversion tools bundle | `toolsets.icons` |
| `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH` | `osslsigncode` binary | `toolsets.winCodeSign` |
| `ELECTRON_BUILDER_RCEDIT_PATH` | `rcedit` binary | `toolsets.winCodeSign` |
| `ELECTRON_BUILDER_WINDOWS_KITS_PATH` | Windows SDK / signtool kit directory | `toolsets.winCodeSign` |
| `SIGNTOOL_PATH` | Path to `signtool.exe` | `win.sign` / `toolsets.winCodeSign` |
| `USE_SYSTEM_WINE` | Forced the host-installed Wine instead of the downloaded bundle (now the default — `toolsets.wine: "system"`) | `toolsets.wine` (see note) |
| `USE_SYSTEM_SIGNCODE` | Forced the host `signtool`/`signcode` instead of the bundled `winCodeSign` toolset | `win.sign` + `winCodeSign` |
| `USE_SYSTEM_OSSLSIGNCODE` | Forced the host `osslsigncode` instead of the bundled one | `win.sign` + `winCodeSign` |
| `USE_SYSTEM_FPM` | Forced the host-installed `fpm` instead of the bundled FPM | `toolsets.fpm` |

> **v27 tells you at build start.** If any removed variable in this section is still set in the build environment, electron-builder logs a one-time deprecation warning naming the variable and its replacement, and for most of them then **fails the build** with a message naming the `toolsets` replacement. `MKSQUASHFS_PATH`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH` and `ELECTRON_BUILDER_WINDOWS_KITS_PATH` only warn: they no longer have any effect. Unset them once you have migrated to the `toolsets`/`win.sign` config.

The two signing `USE_SYSTEM_*` variables (`USE_SYSTEM_SIGNCODE`, `USE_SYSTEM_OSSLSIGNCODE`) have **no env-var replacement** — configure signing through [`win.sign`](./v27-config-changes.md#windows-signing-winsign) and the `winCodeSign` toolset instead. `USE_SYSTEM_WINE` is replaced by `toolsets.wine: "system"`, which is already the default. `USE_SYSTEM_FPM` is **also removed**: supply a custom FPM via `toolsets.fpm: { url: "file:///path/to/dir" }`. On Windows there is no bundled FPM, so an FPM-based target **requires** an explicit custom `toolsets.fpm` and otherwise fails the build with an `InvalidConfigurationError`.

The `url` is an `https://` URL of an archive (downloaded, checked against `checksum` and cached), a `file://` URL of an archive (checked against `checksum`, then extracted), or a `file://` URL of a directory (used as it is, without `checksum`). The bundle must mirror the directory layout of the corresponding built-in bundle (see [electron-builder-binaries/packages](https://github.com/electron-userland/electron-builder-binaries/tree/master/packages)).

```json5
// Remote bundle (URL)
{ "build": { "toolsets": { "nsis": { "url": "https://example.com/my-nsis-bundle-1.0.tar.gz", "checksum": "<SHA-256 hex or base64 SHA-512 of the archive>", "version": "my-custom-1.0" } } } }

// Local directory (no checksum required)
{ "build": { "toolsets": { "appimage": { "url": "file:///path/to/my-appimage-tools-dir" } } } }
```

> **Wine note:** macOS and Linux both use the host-installed Wine by default (`"latest"` resolves to `"system"`), so `USE_SYSTEM_WINE` can simply be dropped. electron-builder starts it only from an absolute path, never from `PATH`: from its install locations, or from [`toolsets.executables.wine`](../toolsets.md#executables) for a Wine installed elsewhere. A custom Wine bundle is a `ToolsetCustom` object on `toolsets.wine`, whose directory must contain a prebuilt `wine-home` prefix alongside `bin/` and `lib/`.

Supported archive formats: `.zip`, `.7z`, `.tar.gz`, `.tar.xz`. **Exception for `sevenZip`**: because 7-Zip is used to extract `.7z` and `.tar.xz` archives, a custom `sevenZip` bundle can only be supplied as a `.tar.gz`, `.zip`, or bare `file://` directory.

### Host programs are started from their install locations, never from `PATH` {#host-programs-absolute-paths}

**How you'll find out:** **Fails the build** with an `InvalidConfigurationError` that names the program and the locations tried, with a link here.

electron-builder starts `powershell`, `pwsh`, `wine`, `mono`, `prlctl`, `productbuild`, `pkgbuild`, `codesign`, `hdiutil`, `tiffutil`, `sips`, `actool`, `zip`, `pkgutil`, `lzip`, `snapcraft`, `flatpak` and `flatpak-builder` from their default install locations, listed in [`toolsets.executables`](../toolsets.md#executables), and `notarytool` and `stapler` through `/usr/bin/xcrun`. A program installed anywhere else, such as on NixOS, under a custom prefix or with Linuxbrew, is not found.

**Action is required only if** a build fails here: install the program in one of its default locations, or set the `file://` URI of its location:

```json5
{ "build": { "toolsets": { "executables": { "snapcraft": "file:///run/current-system/sw/bin/snapcraft" } } } }
```

### `CI_BUILD_TAG` environment variable {#ci_build_tag-environment-variable}

**How you'll find out:** **Warns, then fails the build**, with a link here.

Removed. Use `CI_COMMIT_TAG` (the standard GitLab CI variable) to provide the release tag. A build with `CI_BUILD_TAG` still set fails.

### `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` renamed {#electron_builder_binaries_allow_http-renamed}

**How you'll find out:** **Warns during the build**, with a link here, when the old name is set. The old name has no effect.

Renamed to `ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP` to make the security implication explicit. The behavior is unchanged: set it to `true` to permit non-`localhost` plain-HTTP mirror / download-override URLs that would otherwise be rejected. Set the new name instead; the old one is no longer read.

---

## Dependencies & file copying

### `node_modules` are arch/os-filtered (except macOS `universal`) {#node_modules-are-now-archos-filtered-on-every-build}

**How you'll find out:** **Info log only.** The build lists the excluded packages in one summary line.

v27 filters `node_modules` by each package's `package.json` `cpu` / `os` fields against the **target** arch and platform on every build except a macOS `universal` build: a dependency that declares an incompatible `cpu`/`os` for the target is left out of the packaged app. electron-builder 26 did not filter by `cpu`/`os` and copied the installed `node_modules` as they were. The x64 and arm64 slices of a `universal` build keep the same packages, and electron-builder passes their single-arch files to `@electron/universal` as `singleArchFiles`.

**No action is required for typical projects**: the packaged app leaves out the packages that declare another platform or arch (such as `@esbuild/darwin-arm64` in an x64 build). It matters only if you intentionally bundled a cross-arch or cross-os optional binary: include it explicitly via `extraResources` / `files`.

### Redundant production `dependencies` are excluded, not rejected {#redundant-production-dependencies-are-excluded-not-rejected}

**How you'll find out:** **Info log only** for `electron` / `electron-builder`. **Warns during the build** when `electron-prebuilt`, `electron-rebuild` or `electron-nightly` are packaged. Setting the removed `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` variable **fails the build**.

In v26, listing `electron` or `electron-builder` under `dependencies` aborted the build with a hard `InvalidConfigurationError`. In v27 these packages are **excluded from the copied `node_modules`** (logged once) and the build proceeds. They stay valid production dependencies for tooling such as SBOM, license, and vulnerability tracking — electron-builder simply provides them another way (the Electron runtime is embedded separately), so a copy inside `app.asar` would be redundant.

The excluded set is configurable through the new [`ignoredProductionDependencies`](../configuration.md) build option, which defaults to:

```json5
{
  "build": {
    "ignoredProductionDependencies": ["electron", "electron-builder"]
  }
}
```

Overriding the option **replaces** the default list, so keep `electron` and `electron-builder` in it unless you intend to ship them.

- **Add** a name to exclude a production dependency that does not need a copy in `node_modules`. This is the common case when a bundler (Vite, webpack, esbuild, …) already inlines the package into your app code: keep it in `dependencies` so SBOM/license tooling still sees it, and add it here so a duplicate copy is not packaged.

  ```json5
  {
    "build": {
      "ignoredProductionDependencies": ["electron", "electron-builder", "react", "react-dom"]
    }
  }
  ```

- **Remove** a name to keep it in the copied `node_modules` after all (e.g. drop `"electron-builder"` from the list to ship it inside the app).

Only dependencies **your app declares directly** are eligible for exclusion. A listed name is dropped together with the transitive dependencies required **only** by it, while anything also required by a legitimate production dependency (npm/pnpm dedupe it into a single hoisted entry) is kept — and a matching name that appears solely as a transitive dependency of a kept package is never excluded. One footgun to be aware of: a kept package that `require()`s an excluded name at runtime **without declaring it** (relying on hoisting of your app's copy) will crash with `MODULE_NOT_FOUND` — declare that dependency properly in the package that needs it, or remove the name from the list. Matching is by the declared dependency name, so an npm alias (`"custom-electron": "npm:electron@^30.0.0"`) must be listed by its alias key.

#### `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` is removed — and the default flipped {#allow_electron_builder_as_production_dependency-is-removed-and-the-default-flipped}

In v26, this (undocumented) environment variable was the only way to keep `electron-builder` in `dependencies` without erroring, and setting it meant the package **was bundled** into the app. In v27 setting the variable fails the build, and the behavior is the opposite: `electron-builder` is in the default ignore list, so it is **silently excluded** from the copied `node_modules` (an info-level log is the only trace). If you relied on the env var to actually ship `electron-builder` inside your app, you must now override the list and drop `"electron-builder"` from it, e.g. `"ignoredProductionDependencies": ["electron"]`.

#### `electron-prebuilt` / `electron-rebuild` no longer error — and are NOT excluded {#electron-prebuilt-electron-rebuild-no-longer-error-and-are-not-excluded}

The v26 hard error also rejected `electron-prebuilt` and `electron-rebuild` in `dependencies`. v27 removes that guard **without** adding them to the default ignore list, so if you declare them they **ship inside your app**, with a build warning for each — `electron-prebuilt` drags a full Electron binary along. Both packages are long deprecated (`electron-prebuilt` was renamed to `electron` in 2016; `electron-rebuild` moved to `@electron/rebuild`), which is why this major release drops the special-casing and does not carry it forward. `electron-nightly` was never guarded and is likewise not in the default list. If you use any of them:

- **Preferred**: migrate — replace `electron-prebuilt` with `electron`, and `electron-rebuild` with `@electron/rebuild` in `devDependencies`.
- Otherwise: move them to `devDependencies`, or add them to `ignoredProductionDependencies` (e.g. `["electron", "electron-builder", "electron-prebuilt", "electron-nightly"]`) if they must stay declared as production dependencies for tooling.

This is a runtime behavior change, not a config-key rename, so `electron-builder migrate-schema` does not modify your config for it.

### `allowMissingDependencies` now fails the build {#allowmissingdependencies-now-fails-the-build}

**How you'll find out:** **Fails the build**, listing every missing dependency, with a link here.

A production dependency that cannot be resolved during `node_modules` collection is now a **hard error**. In v26 this logged `cannot find path for dependency` / `dependency not found on disk` warnings and produced a package that failed at runtime with `MODULE_NOT_FOUND`; v27 fails the build up front, listing every missing dependency at once.

```json5
{ "build": { "allowMissingDependencies": true } }   // restore the v26 warn-only behavior
{ "build": { "allowMissingDependencies": ["some-pkg"] } }  // allow only specific names
```

`false` / `null` / omitted (the default) fails on any missing production dependency. Missing **optional** dependencies (declared in `optionalDependencies`, e.g. `fsevents` on Linux/Windows) are always allowed and never fail the build.

**Action:** if a build that previously succeeded now fails here, fix the installation, list the affected names in `allowMissingDependencies`, or set it to `true` to keep the v26 behavior.

### Dependency names are validated {#dependency-names-are-validated}

**How you'll find out:** **Fails the build**, naming the key and where it was found, with a link here.

A dependency name, as a `package.json` lists it or the package manager reports it, is one folder name or `@scope/name`: it has no empty, `.` or `..` segment, no `@` other than the one that starts the scope, and no backslash, colon or NUL character. electron-builder checks each dependency name it reads while it collects `node_modules`, and any other name fails the build with `InvalidConfigurationError` (code `ERR_ELECTRON_BUILDER_INVALID_DEPENDENCY_NAME`).

**Action is required only if** a build fails here: correct the key, or remove it, in the `package.json` that lists it, or, when the error names a dependency, update or replace that dependency.

### Native binaries are verified against the target {#native-binaries-are-verified-against-the-target}

**How you'll find out:** **Fails the build**, with a link here, for a `.node` addon built for another target. Other mismatched native files only warn.

After the app is packed, electron-builder reads the header of every `.node` addon in `app.asar`, `app.asar.unpacked` (or the unpacked `app` directory) and checks its format and machine type (ELF `e_machine`, Mach-O `cputype` including every slice of a fat binary, PE `Machine`) against the target platform and arch. A mismatch is now a **hard error** naming the file, what it was built for and what was expected. In v26 a stale or host-platform binary left in `node_modules` by a skipped or cached rebuild was packaged silently and only failed at runtime (`invalid ELF header`, `not a valid Win32 application`, `incompatible architecture`). For a macOS universal build each per-arch slice is checked before the slices are merged.

Other native files (`.so`, `.dylib`, `.dll`, `.exe`, extensionless executables) that mismatch only log a warning, since packages legitimately bundle helper binaries for several platforms. Files whose package declares another platform in `package.json` `os`/`cpu`, or whose path names another platform/arch (prebuildify's `prebuilds/linux-arm64/`, `@img/sharp-darwin-arm64`), are skipped.

```json5
{ "build": { "nativeModules": { "verifyNativeBinaries": "warn" } } }  // log mismatches, keep packaging
{ "build": { "nativeModules": { "verifyNativeBinaries": false } } }   // skip the check
```

Relatedly, `nativeModules.buildDependenciesFromSource` no longer skips the native rebuild for a target whose platform differs from the host (which shipped the host's binary). Native modules cannot be cross-compiled from source, so for such a target the rebuild runs with prebuilt binaries for the target instead, and a warning is logged.

**Action is required only if** a build fails here — rebuild native dependencies for the target (for a cross-platform target, the module needs a prebuilt binary for it), or opt out as above.

### `extraFiles` / `extraResources` destinations are validated {#extrafiles--extraresources-destinations-are-validated}

**How you'll find out:** **Fails the build**, with a link here.

A `to` path that is absolute (POSIX, drive-letter, or UNC) or that escapes the build output directory throws an `InvalidConfigurationError`.

**Action is required only if** a build starts failing here — make the `to` path relative and keep it inside the output directory.

### `files` destinations stay inside `app.asar` {#files-destinations-stay-inside-app-asar}

**How you'll find out:** **Fails the build**, naming the file and its path in the archive, with a link here.

Every file packed into `app.asar` has its path inside the archive. The `to` of a `fileOptions.files` entry is relative to the root of the archive, the app directory, so with asar enabled a `to` that leads out of it (`to: ../extra`) fails the build with `InvalidConfigurationError`.

**Action is required only if** a build fails here: keep the `to` inside the app directory, or copy those files with `extraResources`.

### Platform `files` are merged with the root ones {#platform-files-are-merged-with-the-root-ones}

**How you'll find out:** **Warns during the build** once when both the root `fileOptions.files` and the platform section (e.g. `mac.fileOptions.files`) have patterns for the app directory, or when a FileSet in `fileOptions.files` copies the app directory to another folder or stands before the other patterns, or when a root pattern such as `dist/**` includes the unpacked app of the output directory.

In v26, such a build applied the [default exclusions](../contents.md#default-file-inclusion) to the platform patterns only and packed whatever the root patterns matched, without an error. With `"**/*"` at the root and any pattern in the platform section, `app.asar` could hold the output directory (with the unpacked Electron app in it), the build resources, `package-lock.json`, `.git` and the electron-builder configuration file, and a platform `!` pattern had no effect on what the root patterns included. In v27:

- The default exclusions apply to every pattern for the app directory, whether it comes from the root, a platform section, an extended configuration or the command line, to a FileSet that copies the app directory to another folder, and to patterns that follow a FileSet for another directory.
- A platform `!` pattern excludes from the files the root patterns include, and a platform pattern without `!` adds files to them.
- A platform section with only `!` patterns no longer brings in `**/*` when the root patterns include files: root `src/**` with the platform `!src/x` packs `src` without `src/x`, not the whole app directory.
- A pattern that names the output directory (`dist/**`) packs what your bundler writes there, but not the unpacked app (`dist/*-unpacked`), also at the root. v26 left it out only when the pattern stood in a platform section.
- When a FileSet copies another directory over the app directory (`{from: "override", to: "."}`) and both have the same file, `app.asar` holds the file of the FileSet, as with root patterns only. In v26 the app directory's own file won when a platform section had patterns too.

Which files a FileSet with another `from` directory includes, `extraResources` and `extraFiles` are unchanged.

**Action is required only if** the app needs a file that is no longer packed. Name it in `fileOptions.files`, at the root or in the platform section, e.g. `package-lock.json`, or `dist/**` for a bundle in the output directory. These files cannot be named this way, copy them with `extraResources`: the electron-builder configuration file, `._*` files, and `.editorconfig`, `.yarnrc.yml` and `.yarn` in the root of the app directory.

### Output directory in a two-package structure {#output-directory-in-a-two-package-structure}

**How you'll find out:** **Warns during the build** once when the output directory is inside the app directory, or when the app directory has a folder with the output directory's relative path, unless a `fileOptions.files` pattern names that folder.

With a [two-package structure](../tutorials/two-package-structure.md), v26 took the path of the output directory relative to the project directory and excluded it from the app directory. With the output directory `dist` and the app directory `app`, it left out `app/dist`, which is not the output directory, and with the output directory `app/dist` it packed the unpacked Electron app. In v27 the output directory is excluded where it is: `app/dist` is packed in the first case and left out in the second.

**Action is required only if** `app/dist` must stay out of the app (add `"!dist"` to `fileOptions.files`), or if the output directory is inside the app directory and holds files the app needs (name them, e.g. `dist/**`, or move the output directory).

### Packaged files and symlinks are checked by their real path {#packaged-files-and-symlinks-are-checked-by-real-path}

**How you'll find out:** **Fails the build** with `ERR_ELECTRON_BUILDER_FILE_OUTSIDE_WORKSPACE` or `ERR_ELECTRON_BUILDER_PATH_OUTSIDE_ROOT`, with a link here. A copied symlink that is kept because it leads into the workspace or the package-manager store **warns** once.

A file of the app (in `app.asar`, or copied with `asar: false`) that is a symlink, or is reached through one, is packaged only when its real path is inside the workspace root, the project or app directory, or the package-manager store (pnpm's `storeDir` / `virtualStoreDir`). Copies, and the files electron-builder writes itself (`app-update.yml`, `elevate.exe`, …), stay inside the app output directory by real path: a destination that leads out of it through a symlink fails the build, and a symlink at a destination file is replaced, not followed. `extraResources` / `extraFiles` keep a copied symlink only when it stays inside the app output directory or leads into the workspace or the package-manager store. With `asar: false`, a symlink in the app directory that leaves it is copied as the file it points to, so the first rule applies to it. The Windows `zip` / `7z` targets, the NSIS app package, AppX/MSIX and Squirrel.Windows store what a symlink points to, so they refuse a symlink in the app that leads outside it.

This affects an `npm link` or a `file:` dependency outside the workspace, a symlink into the home or temp directory, and an `extraResources` / `extraFiles` symlink that leads outside the output.

**Action is required only if** a build fails here: add the linked package to the workspace (`pnpm-workspace.yaml`, `workspaces` in `package.json`), install it from a tarball (`npm pack`) or the registry, or replace the symlink with a copy of what it points to (or exclude it with a `!` pattern). Allow an intended link with [`fileOptions.allowExternalLinks`](../contents.md#allowing-external-links): `true`, or a list of the directories it may lead into. A write through a symlink is always refused. See [Symbolic links](../contents.md#symbolic-links).

### `asar.ordering` is now applied {#asar-ordering-is-now-applied}

**How you'll find out:** **Warns during the build** once when an ordering file is applied. **Fails the build** when the file is missing.

`asar.ordering` was documented and validated in v26 but never read: the archive was always packed dependencies first, app files last. v27 honors it: the files listed in the ordering file are packed first in the order of the file, ahead of the default dependencies-first layout, and everything else follows in its original order. Builds that apply an ordering file log a one-time warning pointing here.

Two consequences for projects that already set the option:

- **The archive layout changes once.** Differential updates download most of `app.asar` on the first update after upgrading; later updates are unaffected.
- **A missing ordering file is now an error.** The path is resolved relative to the build resources directory, then the project directory, and the build fails with `InvalidConfigurationError` when neither has it.

Remove the option to keep the default layout, which is tuned for small differential updates.

---

## Architectures & app names {#architectures-app-names}

### `arch: "all"` now expands to x64 and arm64; 32-bit fails fast on Electron 44+ {#arch-all-now-expands-to-x64-and-arm64-32-bit-fails-fast-on-electron-44}

**How you'll find out:** **Warns** when electron-builder's exported `createTargets()` is called with the arch `"all"` for Windows or Linux. **Fails the build** for Windows `ia32` / Linux `armv7l` on Electron 44+.

Two related architecture changes ship in v27:

- **`createTargets(platforms, type, "all")` drops `ia32`.** The `createTargets` function that electron-builder exports expands the arch `"all"` to **x64 + arm64** for Windows and Linux (electron-builder 26: x64 + ia32); macOS keeps x64, arm64 and universal. The CLI has no `all` arch (`--arch` is not an option), and a build without arch flags builds the archs that the `target` configuration lists, or else the host arch, as in electron-builder 26. Electron 44 removed Windows `ia32` builds, and Linux `ia32` zips ended at Electron 19, so x64 + ia32 produced broken or impossible builds on current Electron. **To keep building 32-bit, request `ia32` explicitly** (`Arch.ia32`, or `--ia32`).
- **Windows `ia32` / Linux `armv7l` fail fast on Electron ≥ 44.** Requesting either of those arches against Electron `>= 44` (which [removed those builds](https://github.com/electron/electron/pull/51816)) now throws a clear `InvalidConfigurationError` **before** downloading, instead of dying on an opaque `404`. The check is downgraded to a **warning** when a custom `electronDist` or Electron mirror is configured (it may still provide 32-bit builds).

```
Electron 44.0.0 does not provide windows ia32 builds — Electron 44 removed Windows ia32 and Linux armv7l support (https://github.com/electron/electron/pull/51816). Use electronVersion <= 43.x to keep building for ia32 (32-bit is supported until the v43 series reaches end-of-life in January 2027), or drop the ia32 target. See https://www.electron.build/docs/migration/v27-build-changes#arch-all-now-expands-to-x64-and-arm64-32-bit-fails-fast-on-electron-44
```

**Action:** if you ship 32-bit Windows/Linux builds, either pin `electronVersion` to `43.x` or earlier (supported until January 2027) and request `ia32`/`armv7l` explicitly, or drop those targets. Projects that relied on `"all"` implicitly producing `ia32` must now list it explicitly.

### macOS `productName` and `executableName` are validated, not sanitized {#macos-productname-and-executablename-are-validated-not-sanitized}

**How you'll find out:** **Fails the build** for a name that needs sanitization. A name that is not in NFD form (for example one with a precomposed accented character) **warns once**, with a link here.

electron-builder now **rejects** a macOS `productName` or `executableName` that would require filename sanitization, throwing an `InvalidConfigurationError` at build start (`assertSafeHelperName`). Previously such names were silently normalized/sanitized, which could make the generated `<Name> Helper.app` bundles diverge from `CFBundleName` and break Electron's helper-process discovery.

**Action is required only if** a build starts failing with an "is not a valid macOS app bundle name" error — choose a `productName`/`executableName` that needs no sanitization (avoid path separators, control characters, and other characters stripped by filename sanitization).

**Names are not NFD-normalized when the app is packaged.** The `.app` bundle and, in an unsigned build, the helper bundles and the executable are named with `productName` / `executableName` as configured; electron-builder 26 wrote the NFD (decomposed) form of these file names. A signed build renames the files inside the bundle to NFD before signing, but not the bundle itself. `CFBundleName` is the configured name, as in electron-builder 26. For a name that is not in NFD form (for example one with precomposed accented characters) this changes the bytes of the `.app` file name, which is what external notarization and upload tooling matches on — update anything that hard-codes the normalized form.

### MSI: `arm64` with the legacy WiX bundle fails {#msi-arm64-requires-wix-3}

**How you'll find out:** **Fails the build** of an `msi` or `msiWrapped` target for `arm64` when `toolsets.wix` is `"0.0.0"`, with an error that names the toolset and links here.

The legacy WiX bundle (`toolsets.wix: "0.0.0"`, a WiX 4.0.0.5512 preview) has no `arm64`. In v26 an `arm64` MSI build with it silently produced an **x64** MSI that installed the arm64 app, without saying so. v27 fails that build instead. The default WiX 3.14.1 bundle (`toolsets.wix` unset or `"latest"`) builds a native `Arm64` MSI, and x64 and ia32 builds with the legacy bundle are unchanged.

**Action is required only if** you pin `toolsets.wix: "0.0.0"` and build an MSI for `arm64`: remove the pin, or set it to `"latest"`, to build a native arm64 MSI; or build the `msi` target for `x64` only. See [WiX version and arm64](../msi.md#wix-version-and-arm64).

### NSIS: per-machine arm64 installations go to `Program Files` on Windows on ARM {#nsis-arm64-per-machine-program-files}

**How you'll find out:** **Warns during the build** of an `nsis` or `nsis-web` installer for `arm64` without `x64` that can install per machine (`perMachine: true` or `oneClick: false`).

On Windows on ARM, such an installer now puts a new per-machine installation of the arm64 app into `Program Files`. It used to choose `Program Files (x86)`, the folder for 32-bit apps. An installer that also contains the `x64` app already chose `Program Files`, and nothing changes on x64 or 32-bit Windows or for per-user installations.

An existing per-machine installation keeps its folder: a per-machine update or reinstall goes to the folder recorded in the registry (`InstallLocation`). An installation by an `ia32`-only installer is recorded in the 32-bit registry view: the installer reads its folder there and uninstalls the old `ia32` version as in a normal update, then records the `arm64` installation in the 64-bit view. `/D=<folder>` still overrides the folder.

**Action is required only if** something expects a new per-machine installation of your arm64 app in `Program Files (x86)`, such as a deployment script: update it, or pass `/D=<folder>` to the installer.

### pkg: bundle scripts are registered by exact name {#pkg-bundle-scripts}

**How you'll find out:** **Warns during the build** of a `pkg` target, once, naming the files whose registration changed, with a link here.

The `pkg` target passes the scripts directory (`pkg.scripts`, default `build/pkg-scripts`) to `pkgbuild --scripts`. `pkgbuild` runs the files named exactly `preinstall` and `postinstall` as the scripts of the package. A component package can also have bundle scripts, which the component property list names (`BundlePreInstallScriptPath` / `BundlePostInstallScriptPath`) and which run in addition to the package scripts.

v26 registered every file whose name **contained** `preinstall` or `postinstall` as the bundle script, so:

- a file named exactly `preinstall` or `postinstall` was registered both as the package script and as the bundle script, and could run twice per install;
- a helper such as `my-postinstall-helper` ran as the bundle script, and when several names matched, whichever came last in the directory listing won.

v27 registers only `preinstall.<ext>` and `postinstall.<ext>` (one extension, for example `postinstall.sh`) as bundle scripts. A file named exactly `preinstall` or `postinstall` runs once, as the package script. Every other file is copied into the package for your scripts to call. When there are two bundle scripts for one phase (`postinstall.py` and `postinstall.sh`), the last in sorted order is registered, as in v26, and the build warns.

A setup whose registered bundle script is the same as in v26 (for example `postinstall` together with `postinstall.sh`) does not warn.

**Action is required only if** the warning names a helper you meant to run as a script: rename it to `preinstall.<ext>` / `postinstall.<ext>`, or call it from your `preinstall` / `postinstall` script. For a file named exactly `preinstall` / `postinstall`, no action is needed unless it relied on running twice.

---

## Code signing {#code-signing}

### Windows `publisherName` is validated against the signing certificate {#windows-publishername-is-validated-against-the-signing-certificate}

**How you'll find out:** **Fails the build**, with a link here. `migrate-schema` also prints an advisory for a custom `win.sign.sign` hook without `publisherName`.

A configured `win.sign.publisherName` (v26: `win.signtoolOptions.publisherName` / `win.azureSignOptions.publisherName`) that does not match the signing certificate's subject now fails the build instead of producing an installer that electron-updater would reject every update for. The common triggers are a certificate rotation and the wrong certificate leaking into `WIN_CSC_LINK` / `CSC_LINK` in CI.

**Action is required only if** a build fails here — update `win.sign.publisherName` to the new certificate subject, sign with the intended certificate, or set `win.verifyUpdateCodeSignature: false` to opt out of update signature verification entirely.

A code-signed build whose publisher name cannot be determined now also fails with `InvalidConfigurationError`. This covers every custom `win.sign.sign` hook without `win.sign.publisherName`: a hook may sign with another certificate than any electron-builder can read, so its publisher name is never derived from a certificate, not even one in the config (`certificateFile`, `certificateSubjectName`, `certificateSha1`, `cscLink`) or from `WIN_CSC_LINK` / `CSC_LINK`. It also covers a certificate without a Common Name (including a certificate-store subject). It applies only to builds that write `app-update.yml`: `nsis`, `nsis-web` and `electronUpdaterAware` `appx` targets with a publish configuration, including one inferred from a GitHub `repository`.

**Action:** set `win.sign.publisherName` to the subject of the certificate that signs your app, copied from a binary it already signed ([how](../win.md#how-do-you-delegate-code-signing)) — every component you list must match. Set `win.verifyUpdateCodeSignature: false` instead only if your updates are not Authenticode-signed or you don't use electron-updater.

> **Tip:** `electron-builder migrate-schema` prints an advisory for a custom `win.sign.sign` hook without `win.sign.publisherName`, whatever certificate the config names.

> Related: a build that would write `app-update.yml` without any `publisherName` fails too, and electron-updater 7 rejects updates whose `app-update.yml` has none — see [A missing `publisherName` fails update verification](#missing-publishername-fails-update-verification).

> Related: a `publisherName` matches a value that holds a quote only when it holds the quote too, for example written as the certificate subject shows it (`""` inside a quoted value) — see [Quotes and backslash escapes in a `publisherName` value](#windows-publishername-value-syntax).

### Windows `publisherName` must be a distinguished name {#windows-publishername-must-be-a-distinguished-name}

**How you'll find out:** **Fails the build**, with a link here, for a `publisherName` entry that is not a distinguished name, and `migrate-schema` prints an advisory. electron-updater 7 also warns at runtime about entries that can never match.

Every `publisherName` entry must now be in distinguished name (DN) format — for example `"CN=My Company, O=My Company, C=US"`. v26 also accepted a bare name (`"My Company"`) and compared it with the certificate's Common Name, which electron-updater accepted with a warning.

- **electron-updater 7** never matches a bare name. A DN entry matches when every attribute it lists equals the signer's, in the attribute names Windows uses (`S` for the state or province, not `ST`); attributes it leaves out are not compared. When `app-update.yml` (or `dev-app-update.yml`) has an entry that can never match, the updater warns once, naming the entries, and the `ERR_UPDATER_INVALID_SIGNATURE` failure says so too. This also happens in an app built with electron-builder v26 that ships electron-updater 7 when its `app-update.yml` carries a bare name, such as the Common Name that electron-builder v26 writes when `publisherName` is not set: it wins over `autoUpdater.publisherName`, so every NSIS update is rejected. Ship electron-updater 7 only in a release built with v27 — see [electron-updater 7 needs an app built with electron-builder 27](../features/auto-update.md#electron-updater-7-needs-electron-builder-27).
- **electron-builder v27** fails the build with `InvalidConfigurationError` when an explicit `win.sign.publisherName` (any signing type: `signtool`, `hsm`, `pkcs11`, a custom `sign` hook or `azure`) has an entry that is not a DN, before anything is signed. `publisherName: null` no longer opts out of update signature verification — see [below](#missing-publishername-fails-update-verification).
- **Without `publisherName`**, the build now writes `CN=<common name>` of the certificate to `app-update.yml` (v26 wrote the bare Common Name), with the value quoted the way Windows quotes it in the certificate subject (e.g. `CN=My Company`, or `CN="My Company, Inc."`). Only the CN is compared, so a renewed certificate that keeps the same CN keeps updates working even when its other subject attributes change. For a stricter pin, set a fuller DN explicitly; a renewal that changes an attribute you configured then needs a release, signed with the old certificate, that lists both DNs before you switch to it (see [key rotation](../features/key-rotation.md#windows-code-signing-certificate-rotation)).

**Action:** replace each bare-name entry with a DN — the full certificate subject, which on Windows `(Get-AuthenticodeSignature .\dist\win-unpacked\<App>.exe).SignerCertificate.Subject` prints in the form to use as-is (see also [How do you delegate code signing?](../win.md#how-do-you-delegate-code-signing)), or the attributes of it you want compared. Or remove `publisherName` (unless a custom `sign` hook, PKCS#11 without a certificate file, or Azure signs) to let electron-builder derive `CN=<common name>` from the certificate.

```json5
{ "win": { "sign": { "publisherName": "My Company" } } }                                  // v26: matched the CN — fails in v27
{ "win": { "sign": { "publisherName": "CN=My Company, O=My Company, C=US" } } }           // v27
```

> **Tip:** `electron-builder migrate-schema` prints an advisory for a `win.sign.publisherName` entry that is not a DN (e.g. a bare name).

#### Quotes and backslash escapes in a `publisherName` value {#windows-publishername-value-syntax}

**How you'll find out:** **Fails the build** when a configured `publisherName` leaves out a quote that the certificate subject holds: the publisher check reports the mismatch, naming the configured `publisherName` and the certificate subject, with a link to [Windows `publisherName` is validated against the signing certificate](#windows-publishername-is-validated-against-the-signing-certificate). electron-updater rejects an update (`ERR_UPDATER_INVALID_SIGNATURE`, with a link here when a value of the signer's subject holds a quote) when the `publisherName` of `app-update.yml` or `dev-app-update.yml`, or `autoUpdater.publisherName`, leaves one out.

A `publisherName` value is read as follows:

- Inside a quoted value, `""` is one quote, the way Windows writes a quote in the certificate subject. A common name `Acme "Corp"` is `CN="Acme ""Corp"""` in the subject, and only a value with the quotes matches it: `CN=Acme Corp` does not.
- Outside quotes, backslash escapes are accepted: `\,` or `\+` for the character itself, and `\XX` hex pairs for the UTF-8 bytes of a character, as `openssl x509 -nameopt RFC2253` prints them (`CN=Caf\C3\A9` for `Café`).

**Action is required only if** a value you pin holds a quote: write it with the quotes as the certificate subject shows it, or, when electron-builder signs with a certificate it can read, remove `publisherName` to let it derive `CN=<common name>`, which it writes that way.

```json5
// certificate subject: CN="Acme ""Corp""", O=Acme Corporation, C=US
{ "win": { "sign": { "publisherName": "CN=Acme Corp, O=Acme Corporation" } } }          // fails the build
{ "win": { "sign": { "publisherName": 'CN="Acme ""Corp""", O=Acme Corporation' } } }    // matches
```

### A missing Windows `publisherName` fails update verification {#missing-publishername-fails-update-verification}

**How you'll find out:** **Fails the build**, with a link here, when `app-update.yml` would have no `publisherName`, and `migrate-schema` prints an advisory. electron-updater 7 rejects such updates at runtime with `ERR_UPDATER_INVALID_SIGNATURE` unless the app sets `autoUpdater.publisherName`.

electron-updater 7 verifies the Authenticode signature of a downloaded NSIS update against the `publisherName` in `app-update.yml`, else `autoUpdater.publisherName`; a packaged app, or one with an update config file, rejects the update when neither is set, unless its update config file (`app-update.yml`, `dev-app-update.yml` or the `updateConfigPath` file) opts out. A build that would write `app-update.yml` without a `publisherName` fails unless `win.verifyUpdateCodeSignature` is `false`:

- **electron-updater 7** rejects the update with `ERR_UPDATER_INVALID_SIGNATURE` when `app-update.yml` (or `dev-app-update.yml`, or the `updateConfigPath` file) has no `publisherName` and the app does not set `autoUpdater.publisherName`. A custom `verifyUpdateFileAuthenticodeSignature` / `verifyUpdateCodeSignature` is never called without a `publisherName`. This also applies to an app built with electron-builder v26 that ships electron-updater 7 and has no `publisherName` in `app-update.yml` (an unsigned build, `win.verifyUpdateCodeSignature: false` or `publisherName: null`): electron-builder v26 never writes `verifyUpdateCodeSignature: false`. Ship electron-updater 7 only in a release built with v27, with `win.verifyUpdateCodeSignature: false` if your updates are not Authenticode-signed — see [electron-updater 7 needs an app built with electron-builder 27](../features/auto-update.md#electron-updater-7-needs-electron-builder-27).
- **An app that is not packaged and has no update config file** (development mode without `dev-app-update.yml`, e.g. one that only uses `setFeedURL`) is not verified: its feed is configured by the developer, not by electron-builder.
- **A packaged app whose update config file is missing when the update is verified** verifies the update against `autoUpdater.publisherName`, and without it rejects the update with `ERR_UPDATER_NO_PUBLISHER_NAME` (with a link here); a custom verify function is not called. A download reads the file before it starts, so this happens only when the file goes missing after it was read, for example when the app sets `updateConfigPath` to a file that does not exist after an earlier download. Without the file, the download itself fails, reading it (`ENOENT`). Set `autoUpdater.publisherName` to the subject of the certificate that signs your updates (see [How do you set the publisherName of updates at runtime?](../win.md#how-do-you-set-the-publishername-of-updates-at-runtime)).
- **electron-builder v27** fails the build with `InvalidConfigurationError` when it would write `app-update.yml` (an `nsis`, `nsis-web` or `electronUpdaterAware` `appx` target with a publish configuration of any provider, including one inferred from a GitHub `repository`) while `win.verifyUpdateCodeSignature` is enabled and no `publisherName` resolves: `win.sign: false` / `null`, no code signing certificate (no `certificateFile`, `WIN_CSC_LINK` / `CSC_LINK` or certificate-store lookup), or `win.sign.publisherName: null`. Builds without `app-update.yml` (e.g. `portable`, `zip`, `msi` or a `dir` target only, or `publish: null`) are not affected.
- **The only opt-out of this build failure** is `win.verifyUpdateCodeSignature: false`. At runtime, `autoUpdater.publisherName` verifies updates whose `app-update.yml` has no `publisherName`, and wins over the opt-out. The build then writes `verifyUpdateCodeSignature: false` (and no `publisherName`) into `app-update.yml`, and electron-updater installs updates without verifying their signature, warning once per updater. `publisherName: null` is no longer an opt-out.

**Action:** sign the build with a code signing certificate (electron-builder writes `CN=<common name>` of it), or — when you sign outside electron-builder — set `win.sign.publisherName` to the subject of the certificate that signs your installer. Remove `win.sign.publisherName: null` so that electron-builder derives the publisherName from the code signing certificate (when electron-builder signs with a certificate it can read), or set it to a distinguished name. Set `win.verifyUpdateCodeSignature: false` only if your updates are not Authenticode-signed.

```json5
{ "win": { "sign": false } }                                                                     // fails the build: app-update.yml would have no publisherName
{ "win": { "sign": { "type": "signtool", "publisherName": ["CN=My Company, O=My Company, C=US"] } } } // v27: signed outside electron-builder
{ "win": { "sign": false, "verifyUpdateCodeSignature": false } }                                 // v27: explicit opt-out
```

For testing updates in development (`forceDevUpdateConfig`), put the certificate subject into `dev-app-update.yml` as `publisherName`, or `verifyUpdateCodeSignature: false` to skip the check. Without a `dev-app-update.yml` (a feed set only with `setFeedURL`), the update is not verified, as before.

> **Tip:** `electron-builder migrate-schema` prints an advisory for `win.sign: false` / `null` or `win.sign.publisherName: null` without `win.verifyUpdateCodeSignature: false`.

### `ELECTRON_BUILDER_OFFLINE=1` skips the Windows signing timestamp {#electron_builder_offline-skips-the-signing-timestamp}

**How you'll find out:** **Warns** once per build when it signs a Windows file without a timestamp, with a link here.

electron-builder 26 skipped the timestamp server for signtool and osslsigncode signing only when `ELECTRON_BUILDER_OFFLINE` was exactly `true`. v27 skips it for signtool, osslsigncode, HSM and PKCS#11 signing when the variable is `true` or `1`, like most of electron-builder's other boolean environment variables; an empty value keeps timestamping on. A signature without a timestamp stops validating once the signing certificate expires.

**Action:** unset `ELECTRON_BUILDER_OFFLINE` for release builds. Keep it only for builds that must sign without network access.

### `CSC_FOR_PULL_REQUEST` signs a pull-request build only when it is `true` {#csc-for-pull-request-true}

**How you'll find out:** **Warns** once, with a link here, when a pull-request build that sets `CSC_FOR_PULL_REQUEST` to `1` or an empty value skips signing; with `forceCodeSigning`, the build fails with the same link.

electron-builder signs and notarizes the macOS app of a pull-request build only when `CSC_FOR_PULL_REQUEST` is `true` (surrounding whitespace ignored). Any other value leaves the app unsigned: `1`, and an empty value, which a CI template that maps an unset variable into the environment exports. A pull-request build gets your signing credentials only when the pipeline asks for it by name.

**Action:** set `CSC_FOR_PULL_REQUEST=true` where a pipeline sets it to `1` or an empty value to sign pull-request builds. Set it only if untrusted forks cannot open pull requests against the repository.

### `forceCodeSigning` covers notarization and update manifests, and verifies signatures {#forcecodesigning-covers-notarization-and-update-manifests}

**How you'll find out:** **Fails the build** (only with `forceCodeSigning`), at build start where possible, with a link here. `migrate-schema` prints an advisory when `forceCodeSigning` is set.

In v26, `forceCodeSigning` only failed the build when no code signing identity or certificate was found: notarization and update-manifest signing could still be skipped with a log line, and nothing checked what a signing step produced. In v27, `forceCodeSigning: true` (at the root or on a platform) makes every signing step required, and verifies it:

- **macOS notarization is required.** Without notarization credentials (`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`, `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or `APPLE_KEYCHAIN_PROFILE`) the build fails at build start, before anything is packed — also a `--dir` build, which signs and notarizes the app. The credentials must be in the environment when the build starts. After notarizing, `stapler validate` checks the stapled ticket.
- **macOS signing must be possible.** A build on a host other than macOS, or a pull-request build (where electron-builder skips signing unless `CSC_FOR_PULL_REQUEST=true`), now fails instead of producing an unsigned app.
- **Update manifests must be signed**, also by a build that does not publish — including pull-request builds, and Linux builds, where this is the only effect of `forceCodeSigning`. A missing signing key fails at build start, and so does a signing key outside `updateManifest.publicKey` (unless `allowSigningKeyOutsideTrustList` is set).
- **Signatures are verified.** Every file a Windows signing step reports as signed is read back and must carry a valid Authenticode signature, so a custom `win.sign.sign` hook that signs another path fails the build. The output of a custom `mac.sign` signer is checked with `codesign --verify --deep --strict`. Signed `pkg` and MAS installers are checked with `pkgutil --check-signature`, and a DMG with `dmg.sign: true` must be signed.
- **A prepackaged app must already be signed** (and, on macOS, notarized), since electron-builder does not sign it. `win.sign: false` with a prepackaged app now fails too.
- **Squirrel.Windows `msi: true` fails.** Squirrel.Windows builds that MSI around `Setup.exe` before electron-builder signs it, so the installer inside it is unsigned; use the `msi` target for a signed MSI. Without `forceCodeSigning` it warns.

With or without `forceCodeSigning`, a custom `mac.sign` signer is called when no keychain identity is found; a `mas` app, whose installer needs an identity, is signed that way only under `forceCodeSigning` and is otherwise left unsigned with a warning. electron-builder 26.12.1 to 26.18.1 did not call the signer without an identity.

Explicit opt-outs are honored with a warning: `mac.notarize: false` (for an ad-hoc or development-signed app, or one you notarize yourself, e.g. in an `afterSign` hook), `updateManifest: false`, `win.signExts` exclusions, and a custom `nsis.script` (whose uninstaller electron-builder does not sign). An HSM/KMS signer that signs `latest*.yml` in a later step publishes with `publishAutoUpdate: false` on every provider (see [Key storage](../features/key-rotation.md#key-storage)), or builds without `forceCodeSigning`. Any valid signature counts, including ad-hoc and self-signed ones.

Every signed `latest*.yml` is also read back before it is written, with or without `forceCodeSigning`, so a manifest that would not verify is never written or uploaded.

**Action:** provide the notarization credentials and the update-manifest signing key wherever `forceCodeSigning` is set. Pull-request and local builds that cannot sign turn it off:

```bash
electron-builder --mac -c.forceCodeSigning=false      # pull-request or local builds without credentials
electron-builder --mac -c.mac.forceCodeSigning=false  # when the mac block sets it: a platform value wins over the root one
```

Run [`electron-builder verify`](../cli.md#verify) after a build to check the signatures, notarization and update manifests of its output.

> **Tip:** `electron-builder migrate-schema` prints an advisory when `forceCodeSigning` is set.

### `mac.notarize: true` requires notarization credentials {#mac-notarize-true-requires-credentials}

**How you'll find out:** **Fails the build** (only with `mac.notarize: true`), at build start on a macOS host, with a link here, and `migrate-schema` prints an advisory for it.

`mac.notarize: true` means that notarization is required: a build without notarization credentials (`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`, `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or `APPLE_KEYCHAIN_PROFILE`) fails with an `InvalidConfigurationError`, at build start and again when notarizing — wherever notarization would run: on a macOS host, outside a pull-request build or in one with `CSC_FOR_PULL_REQUEST=true`, and, for the app, unless the configuration turns its signing off (`mac.sign: null`, `sign.identity: null`, or, without a custom signer, no identity lookup: [no `mac.sign.allowedCredentials`, or none of the sources it lists set](#csc-identity-auto-discovery)); a `pkg` installer is notarized whenever it is built. Elsewhere missing credentials only warn. electron-builder 26 treated `true` like leaving `notarize` unset, the default: it notarizes when the credentials are set and skips notarization with a warning otherwise.

**Action:** if you set `mac.notarize: true` only because the docs showed it, remove it: notarization still runs whenever the credentials are set. Keep it where a build without notarization must fail, and make sure the credentials are in the environment when the build starts.

### Base64 certificate values must be standard base64 {#csc-link-standard-base64}

**How you'll find out:** **Fails the build** with an `InvalidConfigurationError` that does not print the value, with a link here.

A value of `CSC_LINK`, `WIN_CSC_LINK`, `CSC_INSTALLER_LINK` or `SNAP_CSC_LINK`, or of the `cscLink` / `cscInstallerLink` options, is read as base64 when it has a `data:…;base64,` prefix, is longer than 2048 characters, or ends with `=`. It must then be standard base64: `A`–`Z`, `a`–`z`, `0`–`9`, `+` and `/`, with `=` padding; line breaks are ignored. A value with surrounding quotes (in cmd.exe, `set CSC_LINK="…"` keeps them: write `set "CSC_LINK=…"`), URL-safe characters (`-`, `_`), missing padding or other stray characters fails the build.

**Action is required only if** a build fails here: re-encode the certificate on one line and store it without quotes. On macOS and Linux: `base64 < certificate.p12 | tr -d '\n'`. In PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path certificate.p12)))`. See [Base64 certificate values](../features/code-signing/code-signing.md#base64-certificate-values).

### The macOS `.pkg` installer is signed with `pkg.identity` {#pkg-installer-identity}

**How you'll find out:** **Warns during the build** once, when `mac.sign` names an identity other than `-`, `pkg.identity` is not set, `CSC_NAME` does not name the same identity, and no `CSC_LINK` (`cscLink`) puts the identities in a temporary keychain.

The `pkg` target signs the installer with `pkg.identity`, else the identity `CSC_NAME` names, else the installer identity electron-builder finds in the [identity sources](#csc-identity-auto-discovery) `mac.sign.allowedCredentials` lists (with `CSC_LINK`, in the temporary keychain it creates from `CSC_LINK` and `CSC_INSTALLER_LINK`, else in the keychain `CSC_KEYCHAIN` names, if set, else across the keychain search list with `keychainSearchList` listed). The identity of `mac.sign` is not used for it. electron-builder 26 used `mac.identity` when `pkg.identity` was not set, so a configuration that named its signing identity only at the `mac` level had the `.pkg` signed with the installer certificate of that name.

**Action is required only if** your configuration names the signing identity only at the `mac` level, and the keychain can hold more than one installer identity or `CSC_NAME` names another identity: set `pkg.identity` to the same name, without a `Developer ID Installer:` prefix (a prefix fails the build).

### macOS signing requires `mac.sign.allowedCredentials` {#csc-identity-auto-discovery}

**How you'll find out:** **Fails the build** with an `InvalidConfigurationError` that links here when `CSC_LINK` (`cscLink`), `CSC_KEYCHAIN` or a named identity (`mac.sign.identity`, `pkg.identity`, `CSC_NAME`) is set, or a `mas` / `mas-dev` build or one with `forceCodeSigning` signs with a keychain identity, and `mac.sign.allowedCredentials` (`mac.allowedCredentials` with a custom signer) is not set. Setting both lists also fails the build. An empty or unknown list, and a `CSC_LINK` or `CSC_KEYCHAIN` that is set but not listed, also fail the build. Without the list and without any of these inputs, the build **warns** once and the app, the DMG and the `pkg` installer are unsigned. `CSC_IDENTITY_AUTO_DISCOVERY` set to any value **warns** once that it is ignored. Skipping an `Apple Development` identity also warns once, and the `forceCodeSigning` error names it.

electron-builder looks up the macOS signing identity only in the sources `mac.sign.allowedCredentials` lists, like [Azure Trusted Signing's `allowedCredentials`](#azure-trusted-signing-allowed-credentials):

- `CSC_LINK`: the temporary keychain electron-builder creates from `cscLink` / `CSC_LINK` (and `CSC_INSTALLER_LINK`);
- `CSC_KEYCHAIN`: the keychain `CSC_KEYCHAIN` names;
- `keychainSearchList`: the keychain search list of the build machine, searched when no listed keychain is set.

A named identity is looked up in these sources only. Without a named identity, a Developer ID build does not fall back to an `Apple Development` identity: name it in `mac.sign.identity` or `CSC_NAME` to sign with it. `mac.sign: null` and `mac.sign.identity: null` skip signing. A custom signer (a function or a module path in `mac.sign`) lists its sources in `mac.allowedCredentials`, as it has no `sign` object; without that list, it is called without a keychain identity. Ad hoc signing (`mac.sign.identity: "-"`) needs no list. See [Identity sources](../features/code-signing/code-signing-mac.md#identity-sources).

<details>
<summary>What changed compared with v26</summary>

- With no identity named, electron-builder 26 signed with the first valid identity of the keychain of `CSC_LINK` or `CSC_KEYCHAIN`, else of the keychain search list, unless `CSC_IDENTITY_AUTO_DISCOVERY=false`; a named identity was looked up there too. Every source has to be listed in `mac.sign.allowedCredentials`, and `CSC_IDENTITY_AUTO_DISCOVERY` is ignored.
- A build that relied on an identity of the build machine's keychains without any configuration is built unsigned, with a warning.
- A Developer ID build without a `Developer ID Application` identity and without a named identity could be signed with an `Apple Development` identity; it falls back only to a custom (non-Apple) certificate.
- `mac.notarize: true` does not require notarization credentials for the app when no identity source is listed or set ([details](#mac-notarize-true-requires-credentials)).

</details>

**Action:** list the sources to sign with. On CI with a certificate in `CSC_LINK`:

```jsonc
"mac": {
  "sign": {
    "allowedCredentials": ["CSC_LINK"]
  }
}
```

List `CSC_KEYCHAIN` for a keychain that `CSC_KEYCHAIN` names, or `keychainSearchList` to sign with an identity of the build machine's keychains, for example on a local machine. Remove `CSC_IDENTITY_AUTO_DISCOVERY`: use `mac.sign.identity: null` to build unsigned. With a custom signer (a function or a module path in `mac.sign`), list the sources in `mac.allowedCredentials` instead, e.g. `"mac": { "sign": "./sign.js", "allowedCredentials": ["CSC_LINK"] }`. `mas.sign` and `masDev.sign` replace the list of `mac.sign`, and a later configuration layer (an `extends` child, or the configuration passed to `build()` or with `-c`) replaces the list of an earlier one.

### Azure Trusted Signing requires `allowedCredentials` {#azure-trusted-signing-allowed-credentials}

**How you'll find out:** **Fails the build** when `win.sign.allowedCredentials` is not set and `win.sign.additionalMetadata.ExcludeCredentials` is not set either. An empty or unknown `allowedCredentials` list, or `allowedCredentials` combined with `ExcludeCredentials`, also fails the build. `ExcludeCredentials` set without `allowedCredentials` **warns** once per build. The errors and the warning link here.

Azure Trusted Signing (`win.sign: { type: "azure" }`) authenticates only with the `DefaultAzureCredential` types listed in `win.sign.allowedCredentials`. Every other type, such as a managed identity of the build machine or an Azure CLI, Azure PowerShell or developer tool login on it, is excluded.

**Action:** list every credential type to sign with, for example `EnvironmentCredential` for the `AZURE_*` variables:

```jsonc
"win": {
  "sign": {
    "type": "azure",
    // ...
    "allowedCredentials": ["EnvironmentCredential"]
  }
}
```

Add `WorkloadIdentityCredential` for workload identity federation, or `ManagedIdentityCredential`, `AzureCliCredential` and the other types for a managed identity or a login on the build machine.

An `ExcludeCredentials` entry in `win.sign.additionalMetadata` is passed to the DLib unchanged and leaves every type it does not exclude enabled; replace it with `allowedCredentials`. A later configuration layer (an `extends` child, or the configuration passed to `build()` or with `-c`) replaces the `allowedCredentials` list of an earlier one. See [Azure credentials](../features/code-signing/code-signing-win.md#azure-credentials) for the credential types.

---

## Publishing & update metadata {#publishing-update-metadata}

### Signed update manifests are required {#signed-update-manifests-are-required}

**How you'll find out:** **Fails the build** when publishing without a signing key. **Warns** otherwise.

Ed25519 signing of `latest*.yml` is new in v27 and **required by default**. A build with a publish policy that includes a target writing auto-update metadata — NSIS, AppImage, deb/rpm/pacman, macOS zip/dmg, or AppX with `electronUpdaterAware` — now fails unless a signing key resolves. The check runs at build start, before anything is packed or uploaded:

```
auto-update manifests must be signed when publishing, but no Ed25519 signing key was found for mac. Generate
one with `electron-builder create-update-key`, then supply it via the ELECTRON_BUILDER_UPDATE_SIGN_KEY (base64-encoded
PEM file) or ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE (path) environment variable, or via updateManifest.signingKey /
updateManifest.signingKeyFile in the build configuration. To publish unsigned manifests anyway, opt out
explicitly with `updateManifest: false`. See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required
```

Only a **publishing** build fails — or any build with [`forceCodeSigning`](#forcecodesigning-covers-notarization-and-update-manifests). A build without a publish policy warns instead, so local builds keep working — which matters because `app-update.yml` is generated whenever a publish configuration exists *or* can be inferred from your `repository` field.

**To adopt it** (recommended):

```bash
npx electron-builder create-update-key          # once; store the base64-encoded PEM as a CI secret
ELECTRON_BUILDER_UPDATE_SIGN_KEY="$(base64 < update-private-key.pem | tr -d '\n')" electron-builder --publish always
```

`ELECTRON_BUILDER_UPDATE_SIGN_KEY` holds the PEM file **base64-encoded on one line**, so masked CI variables can hold it; for several keys, concatenate the PEM files and encode them once (`cat old.pem new.pem | base64 | tr -d '\n'`). `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` and `updateManifest.signingKey` / `signingKeyFile` take PEM. See [Providing the key in CI](../features/signed-update-manifests.md#ci-secrets) for the encode command on each OS. A build signs with at most 16 keys, the most signatures a manifest may carry; more fail the build with an `InvalidConfigurationError` that links here.

:::note[A raw PEM fails the build]
A raw PEM — or any value that is not the base64 of complete PEM private keys — fails the build with an `InvalidConfigurationError` that names the variable and gives the encode command without printing the value. Re-encode the secret, or point `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` at the PEM file. A build script that sets the variable from a PEM string can pass `Buffer.from(pem).toString("base64")`, or set `updateManifest.signingKey` instead.
:::

`electron-builder publish -f` checks every update manifest it is given before it uploads anything: an unsigned manifest is refused, and with `updateManifest.publicKey` set the manifest must be signed by one of those keys (another key is allowed, with a warning, under `allowSigningKeyOutsideTrustList`, but a `publicKey` with an entry that is not an Ed25519 public key fails the check either way, as `electron-builder verify` fails it). Without `publicKey` the signature cannot be checked against a trust list, which warns, and fails under `forceCodeSigning`. Only public keys are used.

**To opt out**, set `updateManifest: false` at the top level or under a platform key. Every build that emits a manifest then logs a warning. `false` also short-circuits the environment variables, so a leftover `ELECTRON_BUILDER_UPDATE_SIGN_KEY` cannot silently re-enable signing. A platform value of `null` is **not** an opt-out — it falls back to the top-level value.

A publishing build whose targets write no update info (for example only snap, flatpak, MSI/MSIX, portable, mas/pkg or plain archives) needs no key. Two more cases need no configuration at all: when every publish provider sets `publishAutoUpdate: false` no manifest is emitted, so the requirement is waived; and a `publicKey` with no private key does **not** satisfy it, since electron-builder still has nothing to sign with (that HSM/KMS workflow either builds without a publish policy, or publishes with `publishAutoUpdate: false` and generates the manifest itself — see [Key storage](../features/key-rotation.md#key-storage)).

:::danger[Opting out is not reversible for a release line]
Once a release embeds a public key, its installs are **fail-closed**: an unsigned manifest is rejected with `ERR_UPDATER_MANIFEST_NOT_SIGNED` and those installs stop updating entirely. Do not switch to `updateManifest: false` after shipping signed manifests, and make sure every pipeline that can publish a release — including a hotfix built from a laptop — has the key.
:::

Installs already in the field are unaffected: each install checks manifest signatures against the public keys in the `app-update.yml` it shipped with, so signature checks start with the installs built after the public key was embedded.

If you run [staged rollouts](../features/auto-update.md#staged-rollouts) by editing `stagingPercentage` in `latest*.yml`, sign the file again after every change: `stagingPercentage` is covered by the signature, and a manifest edited without signing it again is rejected with `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID` by every install that embeds the public key.

See [Signed Update Manifests](../features/signed-update-manifests.md) and [Key Rotation](../features/key-rotation.md).

### Signing key must be in `updateManifest.publicKey` {#signing-key-must-be-in-updatemanifestpublickey}

**How you'll find out:** **Fails the build** when publishing or with `forceCodeSigning`. **Warns** otherwise.

When `updateManifest.publicKey` is set explicitly, it is the whole trust list embedded in `app-update.yml`. If none of the keys the build signs `latest*.yml` with is in that list, installs of the release reject manifests signed with the current key(s), and every later release has to be signed by a listed key. A **publishing** build, and any build with `forceCodeSigning`, fails at build start, before anything is packed or uploaded, with an `InvalidConfigurationError` that names the key ids of the signing keys and of the listed keys (never key material). Any other build only warns.

**Action:**

- **Unintended mismatch** (a stale `publicKey`, or a CI secret that was regenerated): add the signing key's public key to `updateManifest.publicKey` (`electron-builder create-update-key` prints it with its key id), or sign with a key that is listed.
- **Deliberate cutover release** (signed with the old key, which the installs in the field trust, while embedding only the new key): set `allowSigningKeyOutsideTrustList: true` for that release. The build then publishes and logs a warning. Remove it again once you sign with the new key.

```yaml
updateManifest:
  publicKey: "-----BEGIN PUBLIC KEY-----\n…" # the NEW key only
  allowSigningKeyOutsideTrustList: true     # this release is still signed with the OLD key
```

When `publicKey` is not set, the trust list is derived from the signing keys and nothing changes. See [Key Rotation](../features/key-rotation.md#cutover-without-dual-signing).

### `app-update.yml` feed follows the update-writing targets {#app-updateyml-feed-follows-the-update-writing-targets}

**How you'll find out:** **Warns** once per target and feed, with a link here, when a target-level `publish` or a first provider with `publishAutoUpdate: false` makes the embedded feed differ from the first provider of the platform-level (else root) `publish`. Targets with conflicting feeds **fail the build** when publishing and **warn** otherwise.

The feed an installed app polls — the first provider embedded in its `app-update.yml` — is resolved from the `publish` settings of the targets that write update info, not only from the platform/top-level `publish`. This changes package contents in three cases:

- **Target-level `publish`** (e.g. `nsis.publish`, `appImage.publish`, `dmg.publish`) decides the feed: with only `nsis.publish` set, the `app-update.yml` of the NSIS app names that provider. An install that does not call `autoUpdater.setFeedURL()` polls the feed in the `app-update.yml` of the release it runs (in the app's `resources` folder, `Contents/Resources` on macOS): check that file in a release you shipped to see which feed its installs poll.
- **Providers with `publishAutoUpdate: false` are skipped** when a later provider receives the manifest, also in platform/top-level lists: `win.publish: [{ provider: "s3", …, publishAutoUpdate: false }, "github"]` now embeds GitHub, where v26 embedded the S3 feed that never gets a `latest*.yml`. When every provider sets `publishAutoUpdate: false` (the external-signing route), the first one is still embedded.
- **Targets of one app must agree.** One packaged app holds a single `app-update.yml`, so two update-writing targets built from it (for example `dmg` and `zip`, or `nsis` and an updater-aware `appx`) whose feeds differ fail a publishing build at build start with an `InvalidConfigurationError`; a build without a publish policy warns that publishing will fail and writes no `app-update.yml` for that app. Only feed-identifying options are compared — upload-only ones such as `publishAutoUpdate` or `timeout` may differ.

Builds with no update-writing target, or whose only such target opts out (`publish: null`), keep the platform/top-level feed and the GitHub fallback as before. **Action:** only if you use target-level `publish`, per-target feeds within one app, or a disabled first provider — configure `publish` once at the platform level, or check that the embedded feed is the one you publish `latest*.yml` to. See [which settings become the auto-update feed](../publish.md#app-update-yml-feed).

### Suffixed update channels now expand to lower channels {#suffixed-update-channels-now-expand-to-lower-channels}

**How you'll find out:** **Warns during the build** once per expanded channel.

With `generateUpdatesFilesForAllChannels` enabled and a non-GitHub provider, `beta` published `beta.yml` + `alpha.yml` and `latest` published all three — but only when the channel was *exactly* `alpha`, `beta`, or `latest`. A channel with a suffix, such as the per-arch `channel: "${channel}-${arch}"` pattern that resolves to `beta-arm64`, fell through and published a single file, so suffixed pre-release users were never promoted.

v27 reads the base channel off the front of the name and reattaches the suffix:

- `beta-arm64` → `beta-arm64.yml`, `alpha-arm64.yml`
- `latest-arm64` → `latest-arm64.yml`, `alpha-arm64.yml`, `beta-arm64.yml`
- `alpha-arm64` → unchanged (lowest channel)
- bare `alpha` / `beta` / `latest` → unchanged

**This only affects you if you use `generateUpdatesFilesForAllChannels` with a suffixed channel name on a non-GitHub provider.** In that case a suffixed channel now writes 2–3 update files where it previously wrote one, and a `latest-x64` publish overwrites `beta-x64.yml` / `alpha-x64.yml` in the same bucket — changing what live `beta-x64` users are offered. That is the same behaviour bare `latest` has always had, but it is new for suffixed channels. Set `generateUpdatesFilesForAllChannels: false` if you want suffixed channels to keep publishing a single file.

### `latest*.yml` drops legacy top-level `path`/`sha512` {#latestyml-drops-legacy-top-level-pathsha512}

**How you'll find out:** **Silent** in the default case: the fields are no longer written.

The deprecated top-level `path` and `sha512` fields are **not written** to the generated update-metadata files (`latest.yml` / `latest-mac.yml` / `latest-linux.yml`) by default. They were kept for electron-updater **1.x – 2.15.0**, which predate the `files[]` array (introduced in 2.16.0, released 2017). Both fields are emitted only when `electronUpdaterCompatibility` declares a range that intersects those legacy versions — the same mechanism that already controlled the Windows `sha2` field and the legacy `latest-mac.json`. The default `electronUpdaterCompatibility` is `>=7` (electron-builder 26: `>=2.15`), which writes neither field (see [Block map format follows `electronUpdaterCompatibility`](#block-map-format-follows-electronupdatercompatibility)). `UpdateInfo.path` / `UpdateInfo.sha512` are **optional** on the exported TypeScript type.

- **No action** for virtually all projects: every electron-updater since 2.16.0 reads `files[]` and ignores the top-level fields. Already-published `latest*.yml` files are unaffected.
- **If your app code reads `info.path` / `info.sha512`** (e.g. in an `update-downloaded` handler), switch to `info.files[0].url` / `info.files[0].sha512`.
- **If external tooling parses `latest.yml`** (a custom update server or dashboard), point it at `files[]`.
- **If you still ship apps embedding electron-updater 1.x – 2.15**, keep emitting the legacy descriptor by declaring a compatibility range that includes them, e.g. `"electronUpdaterCompatibility": ">=1.0.0"` (also settable per platform, e.g. `win.electronUpdaterCompatibility`).

> Related: metadata validated only by the legacy SHA-256 `sha2` checksum is deprecated — v27 warns and **electron-updater 8 will reject sha2-only metadata (fail-closed)**. Avoid pinning `electronUpdaterCompatibility` to a legacy range unless you actually ship 1.x–2.15 clients.

### Block map format follows `electronUpdaterCompatibility` {#block-map-format-follows-electronupdatercompatibility}

**How you'll find out:** the build **fails** when the app's electron-updater (in `dependencies`, or bundled from `devDependencies` or the development package.json) is outside the `electronUpdaterCompatibility` of a platform it builds, and **warns** once when the range makes it write JSON block maps.

v27 adds a binary `.blockmap` format that electron-updater 7 fetches in parts with HTTP `Range` requests, so a differential update does not download the whole map ([Differential updates](../features/auto-update.md#differential-updates-blockmap)). electron-updater 6 cannot read it. The map is read by the updater already installed in your users' apps, which is what [`electronUpdaterCompatibility`](../features/auto-update.md#compatibility) describes, so the format follows that range, and its default is **`>=7`** (electron-builder 26: `>=2.15`; for the `latest*.yml` fields it also controls, see [`latest*.yml` drops legacy top-level `path`/`sha512`](#latestyml-drops-legacy-top-level-pathsha512)):

| `electronUpdaterCompatibility` | `.blockmap` written | Build |
|---|---|---|
| Unset (`>=7`), or any range of electron-updater 7 and later | Binary (`"v3"`) on Windows and macOS | Fails if the app's own electron-updater is 6 or earlier |
| A range that includes electron-updater 6 or earlier (e.g. `">=6"`) | Gzipped JSON (`"v2"`), as in v26 | Warns once that binary block maps are off and why |

- **Your app ships electron-updater 7:** no action. The first release built with v27 publishes binary maps. Installs that are still on electron-updater 6 (an app version built before you upgraded) cannot read it and download that one update in full ("Cannot download differentially, fallback to full download"); the update installs electron-updater 7, and later updates are differential again. With an artifact name without `${version}` (the default names include it) the next update is a full download too: electron-updater 6 cached no map for the release it could not read, and the installed version's map URL electron-updater 7 derives is the new map's own; that update caches its map, and the ones after it are differential.
- **Your app still ships electron-updater 6:** the build fails with a link here. Upgrade `electron-updater` to 7, or keep it and set `"electronUpdaterCompatibility": ">=6"` (per platform with e.g. `win.electronUpdaterCompatibility`), which keeps the JSON map. Raise the range to `>=7` once your installed apps ship electron-updater 7. Installs on electron-updater 7 update differentially to the first release with binary maps: they compare their cached JSON map with the new binary map, since both describe the same blocks. Only a stored `app.asar` (`nsis.differentialPackage: "store-asar"`), which the binary map cuts into finer blocks, is downloaded whole by that update. The same holds when going back to `"blockmap": "v2"`.
- **Opting out:** `"blockmap": "v2"` always writes the JSON map, whatever the range. `"blockmap": "v3"` asks for the binary map and fails the build when the range includes electron-updater 6 or earlier; `"blockmap": "latest"` follows the newest format the range allows.
- With the JSON map, NSIS packages and their block maps are byte-for-byte what v26 wrote. With the binary map, the 7z header of a differential package is also stored uncompressed and chunked on its own.

An app on electron-updater 7.0.0-alpha.0 to alpha.12: see [Upgrading from a v27 prerelease](./v27-breaking-changes.md#prerelease-binary-block-map).

### S3 publishing requires an explicit `awsCredentials.source` {#s3-publishing-requires-an-explicit-awscredentialssource}

**How you'll find out:** **Fails at publish**, with a link here. Builds that don't publish are silent.

The `s3` publisher no longer picks up AWS credentials from ambient sources, and there is no default source. To publish, set the new `awsCredentials` publish option; only the source it names is consulted:

- **`source: "env"`** reads only `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and the optional `AWS_SESSION_TOKEN`, or the variable names you give in `awsCredentials.env`.
- **`source: "profile"`** reads the named `profile` (required) from the shared config and credentials files (`~/.aws/config` and `~/.aws/credentials`, or `configFile` / `credentialsFile`). Static keys, IAM Identity Center (SSO) sessions from `aws sso login`, `credential_process` and assume-role profiles are supported.
- **`source: "sso-role-chain"`** is for an assume-role `profile` (`role_arn` + `source_profile`) whose chain starts at an IAM Identity Center (SSO) profile. electron-builder walks the chain itself in the same files (up to 5 assume-role hops, cycles rejected), resolves the SSO profile, then calls STS `AssumeRole` for each hop with the previous hop's credentials.

<details>
<summary>What changed compared with v26</summary>

- Publishing to `s3` without `awsCredentials.source` **fails** with an `InvalidConfigurationError` that names the three sources (`env`, `profile` and `sso-role-chain`). Builds that don't publish (e.g. `--publish never`) don't need it.
- `AWS_PROFILE`, `AWS_SDK_LOAD_CONFIG`, `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` are **no longer read**, and `~/.aws/credentials` is no longer used as an implicit fallback.
- When the configured source has no credentials, publishing **fails** with a clear error. electron-builder 26 also read the undocumented `AWS_ACCESS_KEY` / `AWS_SECRET_KEY`: set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, or name the variables in `awsCredentials.env`.
- For a bucket name with dots and no `region`, the region is now looked up **only when publishing**. Builds that don't publish log a warning and leave `region` unset, so set `region` explicitly for dotted bucket names.
- With `source: "profile"`, an assume-role profile whose `source_profile` chain starts at an SSO profile is rejected, because the AWS SDK would resolve that SSO profile without the configured files. Use `source: "sso-role-chain"` for it (see below).
- With `source: "profile"`, a profile that sets `credential_source` (`Environment`, `Ec2InstanceMetadata`, `EcsContainer`), web identity (`web_identity_token_file`) or an `aws login` session (`login_session`), itself or anywhere in its `source_profile` chain, is rejected with an `InvalidConfigurationError`: they read ambient credentials, or an AWS SDK STS / sign-in client that takes its region, endpoint or token cache from `AWS_REGION` / `AWS_ENDPOINT_URL_STS` / `AWS_CONFIG_FILE` / `AWS_LOGIN_CACHE_DIRECTORY`. In CI with OIDC, export the temporary keys first and use `source: "env"`.
- `awsCredentials` is build-time only and is never written to `app-update.yml`. electron-updater is unaffected: it downloads S3 updates without credentials.
- DigitalOcean Spaces (`DO_KEY_ID` / `DO_SECRET_KEY`) is unchanged. The `r2` provider (not in electron-builder 26) reads `CF_R2_ACCESS_KEY_ID` / `CF_R2_SECRET_ACCESS_KEY`.

</details>

**Action is required for every S3 publish configuration.** If CI exports `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (for example `aws-actions/configure-aws-credentials`), choose the env source:

```json
"publish": {
  "provider": "s3",
  "bucket": "my-bucket",
  "awsCredentials": { "source": "env" }
}
```

If you relied on `AWS_PROFILE`, `~/.aws/credentials`, `~/.aws/config` + `AWS_SDK_LOAD_CONFIG=1`, or an SSO login, name the profile:

```json
"awsCredentials": { "source": "profile", "profile": "release" }
```

If your publishing role is assumed from an SSO login through `source_profile` (for example `aws sso login --profile login` plus a `deploy` profile with `role_arn` and `source_profile = login`), opt in to the role chain:

```json
"awsCredentials": { "source": "sso-role-chain", "profile": "deploy" }
```

Each hop honours `role_session_name`, `external_id` and `duration_seconds`. STS is called in the named profile's `region` (default `us-east-1`) with its `sts_regional_endpoints`; `AWS_REGION`, `AWS_PROFILE`, `AWS_CONFIG_FILE` and `AWS_ENDPOINT_URL*` are not read. `credential_source`, `mfa_serial`, `web_identity_token_file` and `credential_process` are rejected in the chain. A chain that starts at static keys or a `credential_process` keeps working with `source: "profile"`.

To keep publish-only keys apart from other `AWS_*` variables in the same job, point `awsCredentials.env` at different names:

```json
"awsCredentials": { "source": "env", "env": { "accessKeyId": "RELEASE_S3_KEY_ID", "secretAccessKey": "RELEASE_S3_SECRET" } }
```

### Snap Store publishing and remote builds require `snapcraft.allowedCredentials` {#snap-store-credentials}

**How you'll find out:** **Fails** with an `InvalidConfigurationError` that names the credential sources and links here, when publishing to the Snap Store or starting a snap remote build without `snapcraft.allowedCredentials`, with an empty or unknown list, with a credential set whose source it does not list, or with no listed source available. A remote build that lists `snapcraftLogin` fails when `snapcraft whoami` reports no login. Local builds are silent.

`snapcraft upload` (the `snapStore` publisher) and `snapcraft remote-build` authenticate only with the sources `snapcraft.allowedCredentials` lists, like [Azure Trusted Signing's `allowedCredentials`](#azure-trusted-signing-allowed-credentials): `cscLink` (`snapcraft.cscLink`), `SNAP_CSC_LINK`, `SNAPCRAFT_STORE_CREDENTIALS`, and `snapcraftLogin` for the `snapcraft login` session of the build machine. The first listed credential that is set is used, in that order; the login session only when no listed credential is set. See [Snap → Authentication](../snap.md#authentication).

<details>
<summary>What changed compared with v26</summary>

- electron-builder 26 used `snapcraft.cscLink`, else `SNAP_CSC_LINK`, else `SNAPCRAFT_STORE_CREDENTIALS`, without any configuration, and with none of them set, `snapcraft upload` and a remote build used the `snapcraft login` session of the build machine. Every source has to be listed.
- A local build passed `snapcraft.cscLink` / `SNAP_CSC_LINK` to snapcraft without any configuration; it passes them only when listed.

</details>

**Action:** list the sources to authenticate with, for example the `SNAP_CSC_LINK` variable of your CI:

```jsonc
"snapcraft": {
  "base": "core24",
  "allowedCredentials": ["SNAP_CSC_LINK"]
}
```

List `cscLink` for `snapcraft.cscLink`, `SNAPCRAFT_STORE_CREDENTIALS` for the plain `snapcraft export-login -` output in that variable, or `snapcraftLogin` to keep using a `snapcraft login` session. A later configuration layer (an `extends` child, or the configuration passed to `build()` or with `-c`) replaces the list of an earlier one.

### Bitbucket Cloud publishing: token without username uses Bearer auth {#bitbucket-cloud-publishing-token-without-username-uses-bearer-auth}

**How you'll find out:** **Warns at publish** when no username is set.

The Bitbucket publisher now selects its authentication scheme by whether a username is present:

- **Username present** (`bitbucket.username`, or the `BITBUCKET_USERNAME` env var) → HTTP **Basic** auth, as before. Use this for an **app password** or an Atlassian **API token** (the username is your Bitbucket username or Atlassian account email).
- **No username** → the token is sent as `Authorization: Bearer <token>` (a repository / project / workspace **access token**). This is the new behavior; previously a token was always sent as Basic auth using the repository owner as the username.

**Action is required only if** your CI sets `BITBUCKET_TOKEN` (or `bitbucket.token`) to an **app password / API token without a username** — those requests now go out as Bearer and will fail authentication. Set `BITBUCKET_USERNAME` (or `bitbucket.username`) so Basic auth is used. Genuine access tokens need no username.

### `github.host`, `gitlab.host` and `keygen.host` must be a host name {#publish-host-must-be-a-host-name}

**How you'll find out:** **Fails at publish** with an `InvalidConfigurationError` that names the option (never its value), with a link here. Builds that don't publish are silent.

`github.host`, `gitlab.host` and `keygen.host` must be an ASCII host name (punycode for an internationalized name), optionally with a port. `gitlab.host` may also have a path, for a GitLab instance under a relative URL root (e.g. `example.com/gitlab`); the path is kept in the API URL. A value with user info (`user@host`), a query, a fragment, a backslash, `%` or an empty path segment, or a path in `github.host` or `keygen.host`, fails at publish.

**Action is required only if** `host` holds more than a host name and port: remove user info, a query or a fragment, and a path from `github.host` or `keygen.host`. Write an internationalized host name in punycode (e.g. `xn--bcher-kva.example`).

### `electron-builder publish` exits with code 1 when publishing fails {#publish-command-exits-with-code-1}

**How you'll find out:** **Fails at publish:** the command exits with code 1 and warns, with a link here.

`electron-builder publish -f` exits with code 1 when publishing fails, for example when a publisher cannot be loaded or an upload fails. v26 logged the error (`error publishing`) and exited with code 0, so a CI step that ran it passed although publishing had failed. The `publish()` and `publishArtifactsWithOptions()` API functions resolve `null` when publishing fails and leave the exit code of your process alone; an update manifest that fails the check before the upload makes them reject with an `InvalidConfigurationError`.

**Action is required only if** a pipeline relied on `electron-builder publish` exiting with code 0 after a failure: fix the failure it logs, or let that step fail without stopping the pipeline (e.g. `continue-on-error: true` in GitHub Actions, or `|| true`).

### `squirrelWindows.remoteReleases` uses `GH_TOKEN` / `GITHUB_TOKEN` only for github.com {#squirrel-remote-releases-token}

**How you'll find out:** **Warns during a Squirrel.Windows build** when `GH_TOKEN` or `GITHUB_TOKEN` is set, `squirrelWindows.remoteToken` is not, and `remoteReleases` has the form of a repository URL (`https://host/owner/repo`) that does not start with `https://github.com/`. If the repository is private, the download of the previous releases then fails the build.

Without `squirrelWindows.remoteToken`, `GH_TOKEN` or `GITHUB_TOKEN` is used to download the previous releases only when `remoteReleases` is `true` or starts with `https://github.com/`. With any other URL they are downloaded without a token. `remoteToken` is used for a repository on any host.

**Action is required only if** `remoteReleases` is a repository that needs a token and does not start with `https://github.com/`:

- For a repository on another host, such as GitHub Enterprise, set `squirrelWindows.remoteToken`, for example in a JavaScript configuration (or pass `-c.squirrelWindows.remoteToken=<token>` on the command line):

  ```js
  squirrelWindows: {
    remoteReleases: "https://github.example.com/owner/repo",
    remoteToken: process.env.GH_TOKEN
  }
  ```

- For a github.com repository written in another form, such as `http://github.com/owner/repo`, write it as `https://github.com/owner/repo`.

A folder with a `RELEASES` file needs nothing. If its URL triggers the warning, end it with `/`: it is then not taken for a repository.

---

## Flatpak build tooling {#flatpak-build-tooling}

### Flatpak: native build, minimum tool versions, `26.08` runtime by default {#flatpak-tooling-requirements}

**How you'll find out:** **Fails the build** for tools that are too old, or `files` / `symlinks` paths that leave the app. **Warns during the build** for the new default runtime and for `DEBUG=@malept/flatpak-bundler`.

The flatpak target no longer depends on `@malept/flatpak-bundler`: electron-builder now drives `flatpak` and `flatpak-builder` itself. It also has a newer default runtime. Six things change:

- **`flatpak` 1.12.4+ and `flatpak-builder` 1.2.2+ are required.** Both versions are checked before the target installs a runtime or runs `flatpak-builder`, and an older tool fails the build with a message naming the required version, e.g. `flatpak-builder 1.0.12 is not supported - version 1.2.2 or newer is required to build the flatpak target`. v26 checked no version. The stock packages of Ubuntu 22.04 (Flatpak 1.12.7, `flatpak-builder` 1.2.2), Debian 12 (1.14.10, 1.2.3), RHEL 8 and 9 (1.12.9, 1.2.3) and newer releases are new enough; those of older releases, such as Ubuntu 20.04 (now only covered by Ubuntu Pro) and Debian 11, are not. With `flatpak-builder` older than 1.4, AppStream metadata in the app cannot be composed with the current SDKs, and with one older than 1.4.4 a build with `flatpak.modules` warns — see [Build Requirements](../flatpak.md#build-requirements). The `ghcr.io/electron-userland/builder` Docker images include both tools from the Flatpak team's PPA; the old Docker Hub images with the date tag `-05.26` or an older one include neither — see [Flatpak in the Docker Images](../features/multi-platform-build.md#flatpak-in-the-docker-images).
- **`flatpak.runtimeVersion` and `flatpak.baseVersion` default to `26.08`.** They defaulted to `20.08`, which Flathub reports as end-of-life (no longer receiving fixes and security updates). A build that sets neither option now produces a bundle for the `26.08` freedesktop runtime, built on the `26.08` Electron base app; a build that sets only one of them gets the new default for the other. The build machine needs the three `26.08` refs (runtime, SDK and base app): whichever is missing is installed at the start of the build — about 3.2 GB in the user installation for all three, measured on aarch64 — and where no remote of the user installation can supply them, for example offline, the build fails with `No remote refs found`. Installed `20.08` refs are no longer used; electron-builder does not remove them. Installing the `26.08` refs and building against them works with the stock tools of Ubuntu 24.04 (Flatpak 1.14.6, `flatpak-builder` 1.4.2). A build that leaves either option unset warns once, naming this change. To keep the previous runtime, set both options to `"20.08"` (quoted in YAML). Setting both, to either version, also keeps the build on that version when a later release changes the default — see [Choosing Versions](../flatpak.md#choosing-versions).
- **`DEBUG=@malept/flatpak-bundler` no longer has any effect.** A flatpak build warns once when `DEBUG` still names it. A failed `flatpak` / `flatpak-builder` command now prints that tool's own output as part of the build error, and `DEBUG=electron-builder` logs every command that is run.
- **The scratch directory is removed when the build finishes.** v26 left a `flatpak-bundler-*` directory (a full copy of the app plus an OSTree repository) in the system temp directory after every build. The stage directory `<outDir>/__flatpak-<arch>`, which v26 left behind when a build failed, is now removed in that case too (unless `DEBUG=electron-builder` is set).
- **`flatpak.files` destinations and `flatpak.symlinks` links must stay inside the app prefix.** A destination or link that leaves the prefix with `..` fails the build with `flatpak.files destination "<path>" is outside the app prefix` (or `flatpak.symlinks link`) before anything is installed; use a path inside the prefix, such as `/lib/<name>`. A destination or link that leads out of the prefix through a symlink placed there by the base app, a module or an earlier `files` pair fails the build too, with `... resolves outside the app prefix (/app in the sandbox) through a symlink`, when it is about to be written. Paths are relative to `/app` in the sandbox.
- **Copying a directory in `flatpak.files` onto a symlink to a directory fails the build** with `Cannot overwrite non-directory with directory` (`ERR_FS_CP_DIR_TO_NON_DIR`). No `org.electronjs.Electron2.BaseApp` branch from 20.08 to 26.08 contains such a link, so this only matters when another base app, a module or an earlier `files` pair creates one — use the directory the link points to as the destination. Symlinks inside a copied directory are kept as they are, including ones that do not resolve on the build machine.

As in v26, every build updates the runtime, SDK and base app that are already installed and installs whichever is missing into the user installation (`flatpak install --user`, which only searches the remotes of the user installation). The commands differ in details: `flatpak install` and `flatpak update` run with `--noninteractive` instead of `--assumeyes`; an install that fails with `No remote refs found` logs a hint with the `flatpak remote-add --user` command to run; and the `flatpak` commands no longer see environment variables whose names look like credentials (`*TOKEN*`, `*KEY*`, `*SECRET*`, `*PASS*`, …). `flatpak-builder` still receives the whole environment when the manifest has `modules`, whose sources may need those variables to download, and the filtered one otherwise.

New in v27: `flatpak.additionalArgs` passes extra arguments to the underlying tools (`flatpakBuilder`, `buildExport` and `buildBundle`, for `flatpak-builder`, `flatpak build-export` and `flatpak build-bundle`), which is what makes [building in unprivileged containers](../flatpak.md#building-in-unprivileged-containers) possible. electron-builder never adds such arguments on its own; when a build fails for lack of FUSE or user namespaces it logs a hint naming the option to set. [Building Flatpak Bundles in CI and Containers](../tutorials/flatpak-in-ci-and-containers.md) covers the image and the build command for such a container.
