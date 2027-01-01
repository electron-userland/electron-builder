# app-builder-lib

## 27.0.0-alpha.19
### Major Changes

- Feat(win): Azure Trusted Signing requires `win.sign.allowedCredentials`, the credential types of the `DefaultAzureCredential` chain to authenticate with, e.g. `["EnvironmentCredential"]` for the `AZURE_*` environment variables. Every type not listed (managed identity, Azure CLI, Azure PowerShell, developer tool sign-ins) is excluded through the DLib's `ExcludeCredentials` or the legacy PowerShell `-Exclude<Type>` switches. A configuration that sets neither `allowedCredentials` nor an `ExcludeCredentials` entry in `additionalMetadata` fails the build with an `InvalidConfigurationError`. A later configuration layer (`extends` child, programmatic or `-c` configuration) replaces an earlier layer's list. An `ExcludeCredentials` entry in `additionalMetadata` is passed through unchanged, warns once that the types it does not exclude stay enabled, and cannot be combined with `allowedCredentials`. See https://www.electron.build/docs/migration/v27-build-changes#azure-trusted-signing-allowed-credentials _[`#10826`](https://github.com/electron-userland/electron-builder/pull/10826) [`dcbf24f`](https://github.com/electron-userland/electron-builder/commit/dcbf24fb66d0266afc2b2c6523b995c93806fdcc)_
- Feat!: Snap Store credentials and macOS signing identities come only from the sources listed in the configuration, like Azure Trusted Signing's `win.sign.allowedCredentials`. Publishing to the Snap Store and snap remote builds require `snapcraft.allowedCredentials`, a list of `cscLink`, `SNAP_CSC_LINK`, `SNAPCRAFT_STORE_CREDENTIALS` and `snapcraftLogin` (the `snapcraft login` session, checked with `snapcraft whoami` for a remote build); they fail with an `InvalidConfigurationError` without the list, with a credential set whose source it does not list, or with no listed source available, and local builds pass only a listed `snapcraft.cscLink` / `SNAP_CSC_LINK` to snapcraft. macOS signing looks up the identity only in the sources `mac.sign.allowedCredentials` lists: `CSC_LINK` (the keychain of `cscLink` / `CSC_LINK`), `CSC_KEYCHAIN` and `keychainSearchList`, for a named identity (`mac.sign.identity`, `pkg.identity`, `CSC_NAME`) too, for the app, the MAS and `pkg` installers and the DMG; a build with `CSC_LINK`, `CSC_KEYCHAIN`, a named identity, a `mas` target or `forceCodeSigning` fails with an `InvalidConfigurationError` without the list, and so does a `CSC_LINK` or `CSC_KEYCHAIN` that is set but not listed. A custom `mac.sign` signer (a function or a module path) lists its sources in `mac.allowedCredentials` instead, and setting both lists fails the build; ad hoc signing (`identity: "-"`) needs no list. Without the list and without any of these inputs, the app, the DMG and the `pkg` installer are built unsigned with a warning, and a custom signer is called without an identity. `CSC_IDENTITY_AUTO_DISCOVERY` is ignored, with a warning. Without a named identity, a Developer ID build does not fall back to an `Apple Development` identity, and warns when it skips one. `findIdentity` takes the list as its fourth argument, and `MacPackager.getSigningSources` returns the keychain and the list of a lookup. A later configuration layer replaces the `allowedCredentials` list of an earlier one, and `mas.sign` / `masDev.sign` replace the list of `mac.sign`. See https://www.electron.build/docs/migration/v27-build-changes#csc-identity-auto-discovery and https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials _[`#10849`](https://github.com/electron-userland/electron-builder/pull/10849) [`38e4512`](https://github.com/electron-userland/electron-builder/commit/38e45129ede3c5a98539d371bf358a4dfe1750ea)_
- Fix(publish)!: a GitHub `tagNamePrefix: ""` is used as written: releases are tagged `1.2.3`, and the default package URL of an `nsis-web` installer points at that tag (electron-builder 26 ignored an empty prefix and tagged `v1.2.3` unless `vPrefixedTagName` was `false`). `GithubOptions.vPrefixedTagName` is removed and a GitHub publish entry that sets it fails the build: set `tagNamePrefix` (default `"v"`); GitLab's `vPrefixedTagName` is unchanged. `electron-builder migrate-schema` rewrites `vPrefixedTagName` and leaves a GitHub `tagNamePrefix: ""` as it is, with an advisory to set `tagNamePrefix: "v"` to keep `v`-prefixed tags. See https://www.electron.build/docs/migration/v27-config-changes#githuboptions-gitlaboptions-vprefixedtagname _[`#10821`](https://github.com/electron-userland/electron-builder/pull/10821) [`614db38`](https://github.com/electron-userland/electron-builder/commit/614db380a2b93e6886fa8e28bb5955099552aef8)_
- Fix(msi): fail an `arm64` `msi` or `msiWrapped` build with the legacy WiX bundle (#10765) _[`#10774`](https://github.com/electron-userland/electron-builder/pull/10774) [`73cea80`](https://github.com/electron-userland/electron-builder/commit/73cea80c6b8863ab56263ec67cebf1fc4da8c297)_

  BREAKING CHANGE: with `toolsets.wix: "0.0.0"` (the WiX 4.0.0.5512 preview, which has no arm64), an `arm64` MSI build fails with an `InvalidConfigurationError` that names the toolset (electron-builder 26 packaged the arm64 app in an x64 MSI). Remove the pin or set `toolsets.wix: "latest"` to build a native arm64 MSI with WiX 3.14.1, or build the MSI for x64 only. x64 and ia32 builds with the legacy bundle are not affected. See https://www.electron.build/docs/migration/v27-build-changes#msi-arm64-requires-wix-3
- Feat!: the `electronCompile` option is removed: a configuration that sets it fails the build, and `electron-builder migrate-schema` removes it. Compile the app's sources with a bundler such as electron-vite, esbuild or webpack before packaging. See https://www.electron.build/docs/migration/v27-config-changes#electroncompile _[`#10821`](https://github.com/electron-userland/electron-builder/pull/10821) [`614db38`](https://github.com/electron-userland/electron-builder/commit/614db380a2b93e6886fa8e28bb5955099552aef8)_

### Minor Changes

- Feat(msi): remember the install directory across upgrades. The MSI writes the directory to the registry value `InstallLocation` under `Software\<upgrade code>` (`HKLM` per-machine, `HKCU` per-user; an upgrade searches both, `HKLM` first) and an upgrade that passes neither `INSTALLDIR` nor `APPLICATIONFOLDER` installs into it again (a first installation does not read it, and neither does an installation that Windows Installer elevates by policy for a user who is not an administrator). A property on the command line wins over the remembered directory. _[`#10746`](https://github.com/electron-userland/electron-builder/pull/10746) [`4d08fd3`](https://github.com/electron-userland/electron-builder/commit/4d08fd395850a7667e60bf7704082c3548f5d750)_

### Patch Changes

- Docs: the Azure Trusted Signing options describe how the signer authenticates: Azure.Identity's `DefaultAzureCredential`, limited to the types in `allowedCredentials`, which tries the `AZURE_*` environment variables first and then the other allowed credential sources of the build machine, such as a managed identity or an `az login` session (on macOS and Linux the signer runs under Wine and does not see the sign-ins of the host) _[`#10817`](https://github.com/electron-userland/electron-builder/pull/10817) [`a66334c`](https://github.com/electron-userland/electron-builder/commit/a66334ce9fb6e7d7dd0a3be0e0ef45738fd7cb88)_
- Fix: build errors and warnings end with a link to the v27 migration section that describes them: the errors for a packaged file or a copied symlink whose real path is outside the workspace or the output (`ERR_ELECTRON_BUILDER_FILE_OUTSIDE_WORKSPACE`, `ERR_ELECTRON_BUILDER_PATH_OUTSIDE_ROOT`) and the warning for a kept symlink, the error for a host program that is not found, the error for a base64 certificate value that is not standard base64 (which never shows the value), the error for a Windows `ia32` or Linux `armv7l` build with Electron 44 or later, and the error for a macOS `productName` / `executableName` that needs filename sanitization. The warning that the `afterSign` hook is skipped because nothing was signed is logged once per process, with its link. A macOS `.app` bundle name that is not in NFD form warns once; signing with the bundled default macOS entitlements, or a MAS app with `@electron/osx-sign`'s `default.mas.plist`, is logged once at info level; and the warning about libraries that fail library validation is logged once per list of libraries, with its link. The warning for a desktop-entry field code such as `%F` in `linux.executableArgs` says to remove it: the `.desktop` `Exec` key passes the opened files to the app as `%U`. The error for a Windows build that writes `app-update.yml` without a `publisherName` says, for `win.sign.publisherName: null`, to remove it so that electron-builder derives the publisherName from the code signing certificate (when electron-builder signs with a certificate it can read), or to set a distinguished name. A core24 build that leaves `snapcraft.core24.plugs` unset, unless `confinement` is `classic`, logs once, at info level, that the app is launched with `--no-sandbox` under snap confinement. Every published package's `exports` map includes `./package.json`, so `require("<package>/package.json")` resolves. A `pkg` build whose `mac.sign` names an identity other than `-`, with no `pkg.identity`, no `CSC_NAME` that names the same identity and no `CSC_LINK`, warns once that the installer is signed with `pkg.identity`, `CSC_NAME` or the installer identity electron-builder finds. _[`#10812`](https://github.com/electron-userland/electron-builder/pull/10812) [`1b5f934`](https://github.com/electron-userland/electron-builder/commit/1b5f9343f2966163f285f28ef2a8770a291ef1d1)_
- Fix(builder-util): programs started through builder-util's `exec` / `spawn` (`doSpawn`, `spawnAndWrite`, `spawnAndWriteWithOutput`) or a packager's `vm` without an `env` get the build's environment without the variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASS`, `CREDENTIAL`, `CSC` or `AUTH` (ignoring case) on every platform, Windows included; on Windows, the first such program logs the names of the variables left out, never their values, with a link to https://www.electron.build/docs/migration/v27-developer-changes#child-processes-get-no-credential-variables. A hook or plugin whose program reads a credential from the environment passes it in `env`: with builder-util's `exec` / `spawn`, that `env` is the program's whole environment (`{ ...process.env, NAME: value }`), and `packager.vm` adds it to the environment without credential variables. The environment of each program electron-builder starts is listed at https://www.electron.build/docs/environment-variables#programs-electron-builder-starts. _[`#10812`](https://github.com/electron-userland/electron-builder/pull/10812) [`1b5f934`](https://github.com/electron-userland/electron-builder/commit/1b5f9343f2966163f285f28ef2a8770a291ef1d1)_
- Fix(mac): `CSC_FOR_PULL_REQUEST` signs and notarizes the macOS app of a pull-request build only when it is `true`; an empty value or `1` leaves it unsigned, and the build warns once, with a link to the docs, when it skips signing for such a value _[`#10825`](https://github.com/electron-userland/electron-builder/pull/10825) [`b186b2f`](https://github.com/electron-userland/electron-builder/commit/b186b2fc4da64e5e142744fc581979ded522b32d)_
- Docs: the auto-update, security, signed update manifest, NSIS, toolset, key rotation, publishing, symbolic link, Flatpak, macOS entitlement and Electron Fuses docs, the `allowInsecureFeed`, `fileOptions.allowExternalLinks` and `flatpak.finishArgs` descriptions and the unsigned update manifest build warning state what a build and an installed app check and accept; the Linux, macOS signing, PKG, file pattern, environment variable, offline build and Docker image docs describe the launcher and desktop file name, the `mac.sign` options, the `.pkg` installer identity, the default ignored files, flatpak debug logging, the seeded Electron checksums and the image tags; the docs name electron-updater 8 for the planned updater removals and default change _[`#10818`](https://github.com/electron-userland/electron-builder/pull/10818) [`ab42d6f`](https://github.com/electron-userland/electron-builder/commit/ab42d6fe056105594b0577077eb07d67cc4aad5b)_
- Docs(linux): the option descriptions say that `afterInstall`, `afterRemove` and `appArmorProfile` replace a default, that `sh` is a Linux target, that the AppImage `license` can be an `.html` file, what the `freebsd` and `p5p` packages contain, and that a build without `snapcraft` makes a `core20` snap. No change to what is built _[`#10833`](https://github.com/electron-userland/electron-builder/pull/10833) [`dc4281f`](https://github.com/electron-userland/electron-builder/commit/dc4281f3b4db2e61a02108604ea1999c85696061)_
- Docs: correct the descriptions of the `beforeBuild` and `onNodeModuleFile` hooks, of the `dmg` options `title`, `format` and `internetEnabled`, of the publish options `requestHeaders` and `timeout`, and of the updater's `disableDifferentialDownload`, `previousBlockmapBaseUrlOverride` and `quitAndInstall()` _[`#10830`](https://github.com/electron-userland/electron-builder/pull/10830) [`c98575f`](https://github.com/electron-userland/electron-builder/commit/c98575f126998653093b90ae9972c665fa7cd0c4)_
- Docs: describe which files `generateUpdatesFilesForAllChannels` writes and to which providers `detectUpdateChannel` applies _[`#10831`](https://github.com/electron-userland/electron-builder/pull/10831) [`1cedeb5`](https://github.com/electron-userland/electron-builder/commit/1cedeb50077d150bdd5b83bd60f35de1f9acef57)_
- Chore: the deprecation warnings for the `autoInstallOnAppQuit`, positional `quitAndInstall` and array `downloadUpdate()` shims, the session-end install warning, the hex sha512 debug message and the `electronUpdaterCompatibility` legacy pin warning name electron-updater 8 instead of v28 _[`#10839`](https://github.com/electron-userland/electron-builder/pull/10839) [`909fdcb`](https://github.com/electron-userland/electron-builder/commit/909fdcbb7ceb0092a3ade2f70bf12c19fe1cfefa)_
- Fix(win): log output, error messages and `builder-effective-config.yaml` mask the HSM key container (`win.sign.keyContainer`, signtool `/kc`) _[`#10820`](https://github.com/electron-userland/electron-builder/pull/10820) [`1e6d335`](https://github.com/electron-userland/electron-builder/commit/1e6d335870913bfeb2a80d8685ccc9bcb4b274c9)_
- Fix(mac): building a `mas` or `mas-dev` target leaves `mac.sign` and `mas.sign` unchanged, so the macOS app built next to it is signed with the `mac` signing options, and a `mas` app built after a `mas-dev` one with the `mas` ones; a custom signer (a function or a module path) in `mac`, `mas` or `masDev` replaces the `sign` before it, is replaced by a `sign` after it and gets no options from a `sign` object, with a one-time warning when a `sign` object comes before or after it; the `mas` and `mas-dev` apps take `extendInfo`, `minimumSystemVersion`, `category` and `darkModeSupport` from the `mac` → `mas` (→ `masDev`) cascade, with a one-time warning when the cascade gives them an `Info.plist` other than the one electron-builder 26 wrote, and the macOS app takes them from `mac` _[`#10797`](https://github.com/electron-userland/electron-builder/pull/10797) [`62ad12b`](https://github.com/electron-userland/electron-builder/commit/62ad12bd7ea6ffefae67bda7486098bb51cf1200)_
- Fix(migrate-schema): `migrate-schema` removes a `snap` key next to a `snapcraft` that is set without merging it (v26 built from `snapcraft` and ignored `snap`) and keeps `snap.artifactName` / `snap.publish` on `snapcraft`, where the snap target reads them; reads `electron-builder.json` as JSON5, as the build does; removes `win.signtoolOptions: null` and `win.azureSignOptions: null`; migrates GitHub tag options under `snapcraft.<base>.publish`; leaves a GitHub `tagNamePrefix: ""` as it is, with an advisory to set `tagNamePrefix: "v"` to keep `v`-prefixed tags, so a second run keeps the empty prefix it writes for `vPrefixedTagName: false`; moves extra `win.azureSignOptions` keys that are `true` or a number into `win.sign.additionalMetadata` as strings and removes the ones set to `null`, `false` or `0`; does not rewrite a config whose only v26 options are ones it leaves in place and reports, such as `squirrelWindows.customSquirrelVendorDir`, so a YAML or JSON5 file keeps its comments; and, for a static config, names the files it `extends` that have v26 options to rewrite, with a `migrate-schema --config` command for each that quotes a path with a space or a shell character. The build-time check for v26 options names a root-level `disableDefaultIgnoredFiles` and a GitHub `vPrefixedTagName` in the `publish` of every section (next to a non-empty `tagNamePrefix`, which wins over it, it says to remove the key), says that `snapcraft.custom` takes only `yaml` when a `base: "custom"` `snapcraft` config sets v26 `snap` options directly, and its error names the files a configuration extends. `electron-builder` declares `json5` and `js-yaml`, which `migrate-schema` loads, in its own dependencies. `migrate-schema` prints its `forceCodeSigning` advisory for a `mas` or `masDev` `forceCodeSigning: true` too, naming the `-c.<platform>.forceCodeSigning=false` override, and names `ELECTRON_CUSTOM_DIR` / `ELECTRON_CUSTOM_FILENAME` and `ELECTRON_DOWNLOAD_CACHE_MODE=2` for the `electronDownload` options it drops. It prints an advisory for `mac.notarize: true`, which fails a build that notarizes without notarization credentials, and the default-entitlements advisory for a custom `mac.sign` signer, which receives `build/entitlements.mac.plist` or the bundled default for the app, and `build/entitlements.mac.inherit.plist` or no entitlements file for its nested code. It also leaves the signing options of a `mas` or `masDev` section that inherits a custom signer in place, with a warning, since a `sign` object of its own replaces that signer for MAS builds; migrates such a section that sets `identity: null`, which skips signing whichever signer is set, like any other section (its options move into its `sign` and the `null` values that mean unset are removed), except that a `mas` section through which a `masDev` with an identity of its own inherits the custom signer keeps its options in place, with the warning, as electron-builder 26 signed that `masDev` with the custom signer; and replaces a bare `mas.sign: null` or `masDev.sign: null` next to a custom signer that the section would inherit with `sign: {}`, which signs with the standard signer, as electron-builder 26 did for `sign: null` (a bare `sign: null` without an inherited custom signer is removed). The line the build-time check prints for `npmSkipBuildFromSource`, `asar-unpack`, `asar-unpack-dir`, `asar.unpackDir`, `helper-bundle-id`, `squirrelWindows.noMsi`, `appImage.systemIntegration` or a root-level `devMetadata`, which electron-builder 26 rejected as well, names no release, and the check's error lists the options under "Your configuration uses an option that electron-builder 27 does not accept" (or "N options"); its `electronGet.cache`, `customDir`, `customFilename` and `force` messages name @electron/get's cache directory, `ELECTRON_CUSTOM_DIR` / `ELECTRON_CUSTOM_FILENAME` and `ELECTRON_DOWNLOAD_CACHE_MODE=2`. _[`#10814`](https://github.com/electron-userland/electron-builder/pull/10814) [`6e05c49`](https://github.com/electron-userland/electron-builder/commit/6e05c49965c71322ad4377fc9e98ae5fe85ad089)_
- Fix(msi): only emit `Icon="…"` on shortcuts and ProgIds when the app has an icon _[`#10821`](https://github.com/electron-userland/electron-builder/pull/10821) [`614db38`](https://github.com/electron-userland/electron-builder/commit/614db380a2b93e6886fa8e28bb5955099552aef8)_

  The MSI template declares `<Icon Id="…"/>` only when `iconPath` is set, but `MsiTarget` referenced that id unconditionally, so building an MSI for an app without an icon failed in `light.exe` with `LGHT0094: The identifier 'Icon:<Product>Icon.exe' could not be found`.
- Docs(msi): the `msiProjectCreated` hook receives the path of the generated `.wxs` project file, not of its directory, and the target that wraps the NSIS installer is named `msiWrapped`, not `msi-wrapped` _[`#10827`](https://github.com/electron-userland/electron-builder/pull/10827) [`0037adb`](https://github.com/electron-userland/electron-builder/commit/0037adb76efc8c213ba1f0d5816c8aea930c3505)_
- Fix: apply negated file patterns with a leading `./`. Before, `"!./secrets/**"` in `files`, `extraResources` or `extraFiles` was ignored without a warning and the files were packaged, although `"./src/**"` and `"!secrets/**"` worked. After, a negated pattern is normalized in the same way as a positive one. _[`#10847`](https://github.com/electron-userland/electron-builder/pull/10847) [`43dfe34`](https://github.com/electron-userland/electron-builder/commit/43dfe34f32e5d6cd2b2174886f9cc752aac79447)_
- Fix(pkg): register bundle scripts by exact name (#10763). Before, every file in the pkg scripts directory whose name contained `preinstall` or `postinstall` was set as the component's `BundlePreInstallScriptPath` / `BundlePostInstallScriptPath`, so a script named exactly `postinstall` was registered both as the package script that `pkgbuild --scripts` runs and as the bundle script, and helpers such as `my-postinstall-helper` were run as the bundle script. After, only `preinstall.<ext>` / `postinstall.<ext>` are registered as bundle scripts, exactly named `preinstall` / `postinstall` run once as the package scripts, of two bundle scripts for one phase the last in sorted order is registered (as in v26) with a warning, and a once-per-process warning names the files whose registration changed from v26. _[`#10778`](https://github.com/electron-userland/electron-builder/pull/10778) [`08431e3`](https://github.com/electron-userland/electron-builder/commit/08431e309052c78b8b4af1e56bd67da1746d53f6)_
- Fix(pkg): warn at build time when no Developer ID Installer identity is found but notarization is configured, since the unsigned package will be rejected by notarization _[`#10777`](https://github.com/electron-userland/electron-builder/pull/10777) [`4496944`](https://github.com/electron-userland/electron-builder/commit/4496944274cf2163e74df90927307f86aa860249)_
- Fix(nsis): `portable.unpackDirName: false` now unpacks the portable app into a directory unique to each launch, as documented. Before, `false` was treated like an unset option: every launch of a build shared one directory in `%TEMP%`, which a second launch deletes and unpacks again while the first one is still running. Leave the option unset to keep the shared directory _[`#10807`](https://github.com/electron-userland/electron-builder/pull/10807) [`99e6c5d`](https://github.com/electron-userland/electron-builder/commit/99e6c5dbe06ffd9d45c1916e99bd70451af47c30)_
- Docs: correct which targets support `protocols` and `fileAssociations`: both also work on Linux, AppX and MSIX, and file associations of an NSIS installer do not need `nsis.perMachine` _[`#10834`](https://github.com/electron-userland/electron-builder/pull/10834) [`9afd3a1`](https://github.com/electron-userland/electron-builder/commit/9afd3a19a8a1877da05839dea5c9752e5076e417)_
- Fix(publish): a build that has a publish provider for a planned target (its target, platform or root `publish`, a token such as `GH_TOKEN` when none of them sets `publish`, or a snap target, which publishes to the Snap Store by default) but no publish policy warns once, at build start, when it runs for a CI tag, as an npm script named `release`, or on CI with a GitHub or Bitbucket provider, and the warning names `--publish` and the `publish` option of `build()`; a `publish` provider named like a policy (`always`, `onTag`, `onTagOrDraft`, `never`) fails the build with an error that points to `--publish`; `PUBLISH_FOR_PULL_REQUEST` publishes a pull-request build only when it is `true`, and the messages of a pull-request build say that `PUBLISH_FOR_PULL_REQUEST=true` publishes it and `CSC_FOR_PULL_REQUEST=true` signs its macOS app, each with your credentials; publishing to GitHub warns when an empty `tagNamePrefix` tags a release without the `v` that the CI tag or the releases of the repository carry; and the build warns when a target-level `publish` or a first provider with `publishAutoUpdate: false` decides the `app-update.yml` feed. _[`#10816`](https://github.com/electron-userland/electron-builder/pull/10816) [`5f01691`](https://github.com/electron-userland/electron-builder/commit/5f01691353426a2d8dcfdf905278b63e1a6f46ae)_
- Docs(updater): block map compatibility matrix and measured differential download sizes _[`#10742`](https://github.com/electron-userland/electron-builder/pull/10742) [`ffa3f15`](https://github.com/electron-userland/electron-builder/commit/ffa3f15b6e6e96c5ecc06d88025de158cffb008a)_
- Fix(publish): an `r2` publish configuration is written to `app-update.yml` as a `generic` feed on its `publicUrl` when `electronUpdaterCompatibility` includes electron-updater versions before 7, or the app's own electron-updater is 7.0.0-alpha.0 to 7.0.0-alpha.4, which read no `r2` feed _[`#10819`](https://github.com/electron-userland/electron-builder/pull/10819) [`d6a14a6`](https://github.com/electron-userland/electron-builder/commit/d6a14a6a4737f5cefef700645663278fb0fa1fd8)_
- Fix(deps): update dependency plist to v5 [security] _[`#10800`](https://github.com/electron-userland/electron-builder/pull/10800) [`9ff0551`](https://github.com/electron-userland/electron-builder/commit/9ff0551a4ccdfe9f3515b2eb1bae0f81d3a64a70)_
- Chore(deps): update dependency tar to v8.1.9 [security] _[`#10850`](https://github.com/electron-userland/electron-builder/pull/10850) [`c6f24fd`](https://github.com/electron-userland/electron-builder/commit/c6f24fdf893ae76161dac898a668052a8d884e4f)_
- Fix(snap): `SNAP_DESTRUCTIVE_MODE` runs a legacy snap build with `--destructive-mode` only when it is `true`; an empty value does not _[`#10816`](https://github.com/electron-userland/electron-builder/pull/10816) [`5f01691`](https://github.com/electron-userland/electron-builder/commit/5f01691353426a2d8dcfdf905278b63e1a6f46ae)_
- Fix: merging a target's options with the platform options (`mac`, `win`, `linux`) or with `nsis` leaves those options unchanged, so a target such as `pkg`, `squirrelWindows`, `nsisWeb` or a snap core (`snapcraft.core24`, ...) does not change the `publish` settings of the other targets of its platform _[`#10796`](https://github.com/electron-userland/electron-builder/pull/10796) [`2f864bf`](https://github.com/electron-userland/electron-builder/commit/2f864bf5f53447b5c8ca3f40368fb84e17f78ac2)_
- Fix(win): give makensis 15 minutes instead of 4 before the build fails, and the build-time Authenticode signature read (Get-AuthenticodeSignature) 3 minutes instead of 60 s: on a build machine busy with other builds, compressing a portable executable and starting Windows PowerShell took longer and failed the build _[`#10841`](https://github.com/electron-userland/electron-builder/pull/10841) [`42ed0a9`](https://github.com/electron-userland/electron-builder/commit/42ed0a992a5cb1663bdc5dc81a6c56b71a3cb475)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`1b5f934`](https://github.com/electron-userland/electron-builder/commit/1b5f9343f2966163f285f28ef2a8770a291ef1d1) [`1b5f934`](https://github.com/electron-userland/electron-builder/commit/1b5f9343f2966163f285f28ef2a8770a291ef1d1) [`c98575f`](https://github.com/electron-userland/electron-builder/commit/c98575f126998653093b90ae9972c665fa7cd0c4) [`909fdcb`](https://github.com/electron-userland/electron-builder/commit/909fdcbb7ceb0092a3ade2f70bf12c19fe1cfefa) [`38e4512`](https://github.com/electron-userland/electron-builder/commit/38e45129ede3c5a98539d371bf358a4dfe1750ea) [`614db38`](https://github.com/electron-userland/electron-builder/commit/614db380a2b93e6886fa8e28bb5955099552aef8) [`1e6d335`](https://github.com/electron-userland/electron-builder/commit/1e6d335870913bfeb2a80d8685ccc9bcb4b274c9) [`5f01691`](https://github.com/electron-userland/electron-builder/commit/5f01691353426a2d8dcfdf905278b63e1a6f46ae) [`5d90880`](https://github.com/electron-userland/electron-builder/commit/5d908802d3706ac81a7892691894e0a87c7a4a75) [`5fab9ae`](https://github.com/electron-userland/electron-builder/commit/5fab9aedc43d8f6807d4aad62382d83380d4a6a1) [`614db38`](https://github.com/electron-userland/electron-builder/commit/614db380a2b93e6886fa8e28bb5955099552aef8) [`42ed0a9`](https://github.com/electron-userland/electron-builder/commit/42ed0a992a5cb1663bdc5dc81a6c56b71a3cb475)

</small>

- `builder-util@27.0.0-alpha.19`
- `builder-util-runtime@10.0.0-alpha.18`
- `dmg-builder@27.0.0-alpha.19`
- `electron-builder-squirrel-windows@27.0.0-alpha.19`
- `electron-publish@27.0.0-alpha.19`

</details>

## 27.0.0-alpha.18
### Major Changes

- Fix(nsis)!: on Windows on ARM, a new per-machine installation by an NSIS installer for `arm64` without `x64` goes to `Program Files` instead of `Program Files (x86)` (an existing installation keeps its folder), and building such an installer with `perMachine: true` or `oneClick: false` warns once about it. See https://www.electron.build/docs/migration/v27-build-changes#nsis-arm64-per-machine-program-files _[`#10699`](https://github.com/electron-userland/electron-builder/pull/10699) [`86ffee8`](https://github.com/electron-userland/electron-builder/commit/86ffee83e27077bfd5aecc62d227faebbec9382d)_
- Fix(nsis)!: `KILL_PROCESS` pops the exit code of the command it runs and leaves `$0`, `$1` and the stack as it found them, so a custom NSIS script (`nsis.include` / `nsis.script`), such as a `customCheckAppRunning` macro, pops no value after `!insertmacro KILL_PROCESS` and reads no exit code from `$0` after it: a `Pop` there takes one of the script's own values. `$IsPowerShellAvailable` is `2` after a PowerShell availability probe that timed out (`FIND_PROCESS` then finds the app by image name through `tasklist`, and `KILL_PROCESS` ends it only through its path-filtered PowerShell command), so a custom script that runs `taskkill` itself whenever `$IsPowerShellAvailable` is not `0` should run it only where it is `1`. A build with a custom NSIS script logs a warning about both once. See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-running-app-check _[`#10719`](https://github.com/electron-userland/electron-builder/pull/10719) [`a2e8bdb`](https://github.com/electron-userland/electron-builder/commit/a2e8bdb1df7720cd9f01fa507192865280eafed6)_
- Fix(win)!: inside a quoted value of a Windows `publisherName` or certificate subject, `""` is one quote, as Windows writes it: a `publisherName` matches a value that holds a quote only when it is written with the quote (`CN="Acme ""Corp"""` for the common name `Acme "Corp"`), the `publisherName` derived from a certificate-store certificate keeps the quotes of its common name, and a backslash at the end of a distinguished name is a character of its last value. See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-value-syntax _[`#10717`](https://github.com/electron-userland/electron-builder/pull/10717) [`5e5ac47`](https://github.com/electron-userland/electron-builder/commit/5e5ac47c7e4a44cec79a1c60e6b0e2fc03dc7791)_

### Patch Changes

- Fix: a dependency name in a package.json that is not one folder name or `@scope/name` (an empty, `.` or `..` segment, an `@` other than the one that starts the scope, a backslash, a colon or a NUL character) fails the build, naming the key and where it was found, whichever search directory or collector would run next; each key the collection keeps is checked as it is listed: as `npm list` reports it for npm, yarn and yarn berry, as `pnpm list` reports it, and as the pnpm collector or the node_modules traversal reads it from a package.json; each dependency is copied to a folder inside the `node_modules` of the package that depends on it, and a file whose path in app.asar leads outside the archive is refused before anything is written _[`#10715`](https://github.com/electron-userland/electron-builder/pull/10715) [`2882e00`](https://github.com/electron-userland/electron-builder/commit/2882e00a0daabffab5c69ae7aff4387c50507149)_
- Fix(nsis): the running-app check ends each PowerShell and tasklist command after 120 seconds without output (`APP_PROCESS_QUERY_TIMEOUT`), and its PowerShell commands write no output apart from error messages of the termination command. No failure of PowerShell or tasklist ends the installer, the uninstaller or an update: only an app that runs does, when the user cancels the prompt that it runs or when it cannot be closed (the Retry/Cancel dialog of the force/retry loop, which silent runs cancel with exit code 2). When a PowerShell availability probe times out, the check finds the app by image name through tasklist, without a PowerShell process query, and ends it only through the path-filtered PowerShell termination, never by image name. When the PowerShell process query fails, times out, cannot start or exits with a code other than 0 and 1 (such as 0xC0000142 when PowerShell crashes at startup), that process check finds the app by image name through tasklist, while ending the app stays path-filtered through PowerShell. tasklist queries WMI as well: when it cannot list processes either (as when the WMI service is disabled), times out or cannot start, the app counts as not running. Where the `Get-CimInstance` call of the termination command keeps failing or PowerShell keeps hanging, the termination ends nothing, and an app that tasklist finds and that keeps running reaches the Retry/Cancel dialog. A path-filtered termination is followed by another process check and the force/retry loop, also when it times out or cannot start. An availability probe that fails without timing out, also when PowerShell crashes at startup, selects the tasklist fallback. `KILL_PROCESS` passes its force flag to `Stop-Process` (`-Force`) and to `taskkill` (`/F`), and restores the registers. With Windows PowerShell 5.1, the check finds a single matching process, as it counts the query results as an array. _[`#10410`](https://github.com/electron-userland/electron-builder/pull/10410) [`aa0c76f`](https://github.com/electron-userland/electron-builder/commit/aa0c76f785b369faaf3b9681ed98b098afb2ecbe)_
- Fix(msi): make the documented `INSTALLDIR` property set the install directory. Before, `msiexec /i app.msi INSTALLDIR="C:\path"` was ignored: the template only had the directory `APPLICATIONFOLDER`, so only `APPLICATIONFOLDER="C:\path"` worked, and it was not a secure property, so Windows Installer dropped it when a standard user started an elevated installation. After, `INSTALLDIR` sets the install directory, `APPLICATIONFOLDER` keeps working, and both are secure properties. The directory is still not remembered on an upgrade; pass the property again. A deployment that already passes `INSTALLDIR`, as the docs said to, installs into that directory from its next version on: the app moves there, and a detection rule that names the default path has to follow. If an `msiProjectCreated` hook already defined the property `INSTALLDIR` or `APPLICATIONFOLDER`, or set `APPLICATIONFOLDER` with `SetProperty` or `SetDirectory`, remove it: the template defines them now, and WiX reports a duplicate symbol otherwise. _[`#10735`](https://github.com/electron-userland/electron-builder/pull/10735) [`48e86c0`](https://github.com/electron-userland/electron-builder/commit/48e86c01640dc7fca5e7a7d7fe0d06dc639812d4)_
- Fix(nsis): the running-app check of the installer and uninstaller hands the directories it looks for to PowerShell in environment variables, set only while a PowerShell command of `FIND_PROCESS` or `KILL_PROCESS` runs (the other processes the installer or uninstaller starts inherit none of them, and a `FIND_PROCESS` or `KILL_PROCESS` of a custom script matches the processes that run from the installation directory, as the check does), its PowerShell commands import their modules from `$PSHOME` and skip the process of the installer or uninstaller itself (an uninstaller run in place with `_?=` neither takes itself for the running app nor ends itself) and the installer that runs the uninstaller of the installed version, which hands that uninstaller its process ID (the uninstaller of a version built with this check does not end the installer process that runs it, also when that installer runs from the installation directory), and without PowerShell it starts `taskkill` directly and `tasklist` through `cmd.exe`, which gets the image name and the user name in environment variables and parses neither, both filtered per user by the user name of its process token; without PowerShell it finds an app whose executable name holds a single quote _[`#10719`](https://github.com/electron-userland/electron-builder/pull/10719) [`a2e8bdb`](https://github.com/electron-userland/electron-builder/commit/a2e8bdb1df7720cd9f01fa507192865280eafed6)_
- Fix: keep installed peerDependencies of production dependencies when collecting node_modules (#10642). Peers that are not installed, optional peers, and peers that are devDependencies of the app (including its workspace root or project dir) or ignored production dependencies (e.g. `electron`) are still left out. _[`#10680`](https://github.com/electron-userland/electron-builder/pull/10680) [`f7815ba`](https://github.com/electron-userland/electron-builder/commit/f7815bab0f02f5e5b4c7149abac438086c34d5f7)_
- Fix(deps): require tar ^8.0.2 [security] _[`#10703`](https://github.com/electron-userland/electron-builder/pull/10703) [`77357aa`](https://github.com/electron-userland/electron-builder/commit/77357aa1357e1bd918d381b7d9eaa689cc45ed0f)_
- Fix(deps): update semver to ~7.8.6 (GHSA-rfgr-cjwv-66j6) and tiny-async-pool to 2.1.0, which drops its semver 5 dependency. Bounded-concurrency work now goes through `mapConcurrently` in builder-util, which keeps the input order of results and the first-rejection behavior of tiny-async-pool 1.x. _[`#10768`](https://github.com/electron-userland/electron-builder/pull/10768) [`cee96e5`](https://github.com/electron-userland/electron-builder/commit/cee96e5ebf3a17a3ff78be74e24ca1179f5cef6b)_
- Fix(squirrel)!: use `GH_TOKEN` / `GITHUB_TOKEN` for `squirrelWindows.remoteReleases` only when it is `true` or starts with `https://github.com/`; for a repository on another host that needs a token, set `squirrelWindows.remoteToken`. See https://www.electron.build/docs/migration/v27-build-changes#squirrel-remote-releases-token _[`#10718`](https://github.com/electron-userland/electron-builder/pull/10718) [`b7a993f`](https://github.com/electron-userland/electron-builder/commit/b7a993f550be6f980f1fc1941e496f1b91d3bfd9)_
- Fix(updater)!: an `updateManifestPublicKey` in `app-update.yml` that is empty or not a string or list of strings, and an `autoUpdater.updateManifestPublicKey` that is not a string or list of strings, fail the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`, and an `app-update.yml` that cannot be read for a reason other than `ENOENT`, or that does not parse to a mapping, fails it with `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE` (an empty `autoUpdater.updateManifestPublicKey` counts as not set); every entry of the trust list must be an Ed25519 public key, so one that is not fails the update check even next to one that verifies the manifest; a private key is refused wherever a public key is expected, `updateManifest.publicKey` included; a manifest carries at most 16 distinct signatures (`MAX_MANIFEST_SIGNATURES`) and a build with more signing keys fails; every distinct signature is tried whatever its `keyId`, and the numbers of a signed manifest must be finite. See https://www.electron.build/docs/migration/v27-runtime-changes#unreadable-update-manifest-key _[`#10729`](https://github.com/electron-userland/electron-builder/pull/10729) [`28421d3`](https://github.com/electron-userland/electron-builder/commit/28421d358eb68f89e5c32140a13a9dab42bda31c)_
- Fix(win): accept only `asInvoker`, `highestAvailable` and `requireAdministrator` for `win.requestedExecutionLevel` when patching the executable manifest, and throw `InvalidConfigurationError` for any other value (the schema enum is checked only when the configuration loads) _[`#10752`](https://github.com/electron-userland/electron-builder/pull/10752) [`d8a892a`](https://github.com/electron-userland/electron-builder/commit/d8a892a975fb8be3df1351fb3ef228dd1b89bfc1)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`5e5ac47`](https://github.com/electron-userland/electron-builder/commit/5e5ac47c7e4a44cec79a1c60e6b0e2fc03dc7791) [`cee96e5`](https://github.com/electron-userland/electron-builder/commit/cee96e5ebf3a17a3ff78be74e24ca1179f5cef6b) [`b7a993f`](https://github.com/electron-userland/electron-builder/commit/b7a993f550be6f980f1fc1941e496f1b91d3bfd9) [`28421d3`](https://github.com/electron-userland/electron-builder/commit/28421d358eb68f89e5c32140a13a9dab42bda31c) [`0a27562`](https://github.com/electron-userland/electron-builder/commit/0a27562a4b711a6348d36fd020dfa116a69898ec)

</small>

- `builder-util-runtime@10.0.0-alpha.17`
- `builder-util@27.0.0-alpha.18`
- `electron-builder-squirrel-windows@27.0.0-alpha.18`
- `dmg-builder@27.0.0-alpha.18`
- `electron-publish@27.0.0-alpha.18`

</details>

## 27.0.0-alpha.17
### Patch Changes

- Fix: the build warning for a `generic` publish `url` with a query string and electron-updater's warning for a download that does not get the feed query name only the query parameters that have a value: a part without a name, or with nothing but `=` after its first `=` (a bare token such as `?token`, `?=token`, `?YWI=` or `?dGVzdA==`, or a name with an empty value such as `?token=`), is counted as `1 value without a name`. The effective configuration (`builder-effective-config.yaml`, the debug output) writes a bare token, with or without base64 padding, and a name with an empty value as `<redacted>` _[`#10697`](https://github.com/electron-userland/electron-builder/pull/10697) [`4499c68`](https://github.com/electron-userland/electron-builder/commit/4499c687a4fa5471140c56f8d32e3115bc886de0)_
- Fix(migrate-schema): remove a leftover `toolsets.linuxToolsMac` (a key of the v27 prereleases, replaced by `toolsets.archive`) whatever its value, in static and JS/TS configs, with a notice naming `toolsets.archive`, and fail a build that still sets it with a message naming `toolsets.archive` instead of a bare unknown-property error; both link https://www.electron.build/docs/migration/v27-config-changes#toolsetslinuxtoolsmac-replaced-by-toolsetsarchive _[`#10706`](https://github.com/electron-userland/electron-builder/pull/10706) [`605b122`](https://github.com/electron-userland/electron-builder/commit/605b1222652930119b6a4a2d4fe4b698a72d418f)_
- Fix(nsis): an `nsis-web` installer started with a `--package-file` that does not exist aborts (exit code 2) _[`#10684`](https://github.com/electron-userland/electron-builder/pull/10684) [`a60ad40`](https://github.com/electron-userland/electron-builder/commit/a60ad40e5e5ff0648eac0da5f57667b5bc853826)_
- Fix(publish): `electron-builder publish -f` and the `publish()` / `publishArtifactsWithOptions()` API upload with a `custom` publish provider instead of failing with "Cannot read properties of null (reading 'type')" and uploading nothing for every entry of the `publish` list, and a custom publisher that reads the packager's app info gets the app's info, including the `-v` build version _[`#10694`](https://github.com/electron-userland/electron-builder/pull/10694) [`d731858`](https://github.com/electron-userland/electron-builder/commit/d731858f8da577eaa5d241a41d42e60c766e28f7)_
- Fix(publish): macros such as `${version}`, `${productName}` and `${env.NAME}` in the root `publish` configuration are expanded again for the uploads of the artifacts `afterAllArtifactBuild` returns, as in v26, and for the files of `electron-builder publish -f`, and `${os}`, which only a platform defines, stays as written there, with a warning, instead of failing the build; the 27.0.0 alphas passed every macro to the publisher unexpanded. A publishing build with `afterAllArtifactBuild` expands those macros at build start, so one that cannot be expanded fails the build before anything is packed. _[`#10696`](https://github.com/electron-userland/electron-builder/pull/10696) [`b25f1a7`](https://github.com/electron-userland/electron-builder/commit/b25f1a75de91395ae39f3acbca915034ff946a4c)_
- Fix(nsis): launch the bundled Windows `makensis.exe` directly instead of through `makensis.cmd`. cross-spawn 7.1.0+ (the GHSA-ghv9-86vm-4v8m fix) doubles the quotes inside arguments passed to batch files, and makensis reads each doubled quote as a literal quote that also ends the quoted text, so quoted `-X` values with spaces (such as `-XOutFile` and `-XVIAddVersionKey`) were split and the build failed with `unterminated string parsing line at <command line>`. Custom `toolsets.nsis` bundles that ship a `makensis.cmd` still run through it _[`#10676`](https://github.com/electron-userland/electron-builder/pull/10676) [`302a9c9`](https://github.com/electron-userland/electron-builder/commit/302a9c94435b203e0fecd4d01e1a69dbd3d9c8fe)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`4499c68`](https://github.com/electron-userland/electron-builder/commit/4499c687a4fa5471140c56f8d32e3115bc886de0)

</small>

- `builder-util-runtime@10.0.0-alpha.16`
- `dmg-builder@27.0.0-alpha.17`
- `electron-builder-squirrel-windows@27.0.0-alpha.17`
- `builder-util@27.0.0-alpha.17`
- `electron-publish@27.0.0-alpha.17`

</details>

## 27.0.0-alpha.16
### Minor Changes

- Feat(asar): experimental opt-in `asar.stableLayout` that keeps every packed file of `app.asar` at its offset in a previous release's archive (`stableLayout.previous`), placing new files and files that outgrew their slot into freed slots or after the previous content, with an optional per-file `growthMargin`. Adding, removing or growing a file then no longer shifts every later file's header offset, so a differential update stops re-downloading most of the asar header. Off by default; the default layout is unchanged. `asar.contentAlignment` now keeps `@electron/asar`'s de-duplicated files sharing one copy instead of writing each again _[`#10499`](https://github.com/electron-userland/electron-builder/pull/10499) [`0c8138c`](https://github.com/electron-userland/electron-builder/commit/0c8138c578858751263fe0f64a60b421324e06e6)_

### Patch Changes

- Fix: the `app.asar` sanity check now also compares the archive's size with the size its header describes. Before, an `app.asar` with extra or missing bytes passed as long as the entry file and `package.json` had a non-zero size in the header. After, an archive with extra bytes past what its header describes fails the build and names both byte counts. A header that describes more bytes than the file has (such as asarmor's default bloat patch, whose entries point far past the end of the file) only logs a warning, and the build goes on, unless the file has bytes after its last entry that fits in it. A truncated `app.asar` cut inside a file now fails for the same reason. An `app.asar` cut at a file boundary, or right after its header, fails when the cut removes `package.json` or the entry file; a cut that removes only other files still only logs the warning. With `asar.contentAlignment` set, the archive is also checked against its header before it is rewritten, so alignment refuses it instead of rewriting it. _[`#10547`](https://github.com/electron-userland/electron-builder/pull/10547) [`072f05f`](https://github.com/electron-userland/electron-builder/commit/072f05ff4b67f422e8d8d274a199e0072e9e7fe3)_
- Fix: the `app.asar` sanity check reads the archive header once per archive instead of once per checked file, and checks the entry file and `package.json` against a header read from the archive on disk, so a build to the same output path earlier in the same process cannot fail it. The warning for a header that describes more bytes than the archive has is logged once per process and says that afterPack hooks that patch the header (such as asarmor) cause it, and that `asar.disableSanityCheck` skips the check. With `asar.stableLayout` set, the archive is checked against its header before it is re-laid out too, the same as with `asar.contentAlignment`. _[`#10547`](https://github.com/electron-userland/electron-builder/pull/10547) [`072f05f`](https://github.com/electron-userland/electron-builder/commit/072f05ff4b67f422e8d8d274a199e0072e9e7fe3)_
- Fix: the build warning about a missing `autoUpdater.crossOriginHeaders` now also covers apps that bundle electron-updater into their own JavaScript, where only an assignment of the property counts _[`#10669`](https://github.com/electron-userland/electron-builder/pull/10669) [`ecf9cd9`](https://github.com/electron-userland/electron-builder/commit/ecf9cd91043a302e2edb173b3afdad93cfb07161)_
- Fix: mask every `cscLink`, `cscInstallerLink` and `pkcs11KeyUri` (only the root `cscLink` was masked), the publish `requestHeaders` and the user info (up to the last `@`, also `user:password@host` without `//`) and query parameter values of URLs anywhere in a value, in `builder-effective-config.yaml`, the debug log and the publish debug log, and leave the value that failed out of the invalid configuration entry of `builder-debug.yml`; name a downloaded certificate link without its user info or query in its warning and in the error of a failed download; download an `https` certificate link directly to a temporary file, not into the download cache, sending its user info as HTTP Basic authentication; and never show a certificate link or a `snapcraft.cscLink` / `SNAP_CSC_LINK` value read as a path in the error for a missing or unreadable file, which now names only the reason (such as `ENOENT`) _[`#10673`](https://github.com/electron-userland/electron-builder/pull/10673) [`d0741a6`](https://github.com/electron-userland/electron-builder/commit/d0741a6b18648ef65ddc579bbb0271621b840a6a)_
- Fix(nsis): Update Italian strings for NSIS installers _[`#10619`](https://github.com/electron-userland/electron-builder/pull/10619) [`18720c1`](https://github.com/electron-userland/electron-builder/commit/18720c18b43880291fcc27af4b1394db710cdacd)_
- Fix(mac): normalize bundle file names to NFD before code signing. Before, a bundle entry carrying a precomposed (NFC) non-ASCII name — `설명서.txt`, `café.txt`, a nested `앱 Helper.app` — was sealed under that name, and the HFS+ volume in a DMG rewrote it to the decomposed (NFD) form, so every such file became a missing sealed resource and macOS refused to launch the app with "the application is damaged". It passed `codesign --verify` and notarization on the build machine, so it only ever surfaced for whoever installed the app. Now, non-ASCII file and directory names inside the signed `.app` bundle are renamed on disk to their NFD form before signing, which matches what the volume stores and keeps the signature valid regardless of `dmg.filesystem`. Opening a file by its precomposed name still works on macOS, but an app that compares `readdir` results against NFC string literals should normalize both sides (e.g. `name.normalize("NFC")`). _[`#10466`](https://github.com/electron-userland/electron-builder/pull/10466) [`b7f3480`](https://github.com/electron-userland/electron-builder/commit/b7f3480f28a7d383485332db4320860c9ff8c2ae)_
- Upgrade `minimatch` to `^11.0.1` and `@electron/asar` to `^4.3.2` (which moves to `minimatch` ^11.0.1 and `glob` ^14) to pick up the fix for GHSA-g3hv-75wg-m249. Also upgrade `ejs` (used for the MSI project templates) to `^7.0.2`, which no longer depends on `jake`, removing the `minimatch` 3 and 5 copies that `jake` and `filelist` brought in. _[`#10539`](https://github.com/electron-userland/electron-builder/pull/10539) [`dbc5014`](https://github.com/electron-userland/electron-builder/commit/dbc5014658d35c93fd0d215091067ce8ea174993)_
- Fix(publish): `electron-builder publish -f` works with a configuration that has a `publish` list: it loaded the configuration and then had it merged into the same file again, which failed validation (JSON, YAML) or crashed with "Converting circular structure to JSON" (a JS config). A `-c` path without a dot (`-c ci/ebconfig`) is read as the configuration file, and an absolute `extends` path without a dot given in the options is too, as one with a dot already was _[`#10630`](https://github.com/electron-userland/electron-builder/pull/10630) [`7fc52ed`](https://github.com/electron-userland/electron-builder/commit/7fc52edab86fada2876e6c0e8879778902f32cac)_
- Fix: a `build` or `directories` key under `extraMetadata` (in the config or via `-c.extraMetadata.*`) fails the build again, as in v26; the 27.0.0 alphas silently dropped or shipped it, or failed with a misleading package.json error. _[`#10672`](https://github.com/electron-userland/electron-builder/pull/10672) [`afde5b3`](https://github.com/electron-userland/electron-builder/commit/afde5b382c865a9a7ffe238b70ffbc303c6ec982)_

  An `em` option passed to the `build()` API gets a targeted error too; both errors name `-c` / `-c.directories` and link to the build-changes migration page.
- Fix: parallel builds that take turns on electron-builder's shared cross-process locks (the toolset lock that Squirrel.Windows and MSI hold for a whole installer build, and the signtool and icons locks) wait up to about 60 minutes for the lock instead of giving up after about 8 minutes while other builds still hold it. A crashed holder's lock is still taken over after 2 minutes. When the wait does run out, the error names the lock file instead of proper-lockfile's bare "Lock file is already being held". _[`#10654`](https://github.com/electron-userland/electron-builder/pull/10654) [`476dd91`](https://github.com/electron-userland/electron-builder/commit/476dd91424987f1c603db60cca5466fd8c8a0e4d)_
- Fix: end the unsigned-manifest, invalid-signature and missing web-package checksum errors, the no-key warning and the warning for a full installer downloaded while `disableWebInstaller` is set to false (logged once per updater instance) with a migration-doc link; the nsis-web installer's abort for an update started without `--package-file` no longer prints a link _[`#10671`](https://github.com/electron-userland/electron-builder/pull/10671) [`e9481ec`](https://github.com/electron-userland/electron-builder/commit/e9481ec94b213c48a2d08e07f69edd1faa8e727e)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`d0d4046`](https://github.com/electron-userland/electron-builder/commit/d0d4046bd2a30f57150ecfa2ef615315dcb96619) [`d0741a6`](https://github.com/electron-userland/electron-builder/commit/d0741a6b18648ef65ddc579bbb0271621b840a6a) [`027550d`](https://github.com/electron-userland/electron-builder/commit/027550d128b5ecba362de994d1539a80441784cc) [`027550d`](https://github.com/electron-userland/electron-builder/commit/027550d128b5ecba362de994d1539a80441784cc) [`12bafb3`](https://github.com/electron-userland/electron-builder/commit/12bafb3ca8f5a83a040e208c8f2b82daf7267af8) [`100cf40`](https://github.com/electron-userland/electron-builder/commit/100cf40d45310bff0fc6bf1d52be8136093eb22c)

</small>

- `builder-util-runtime@10.0.0-alpha.15`
- `builder-util@27.0.0-alpha.16`
- `electron-publish@27.0.0-alpha.16`
- `dmg-builder@27.0.0-alpha.16`
- `electron-builder-squirrel-windows@27.0.0-alpha.16`

</details>

## 27.0.0-alpha.15
### Major Changes

- Feat(nsis)!: an `nsis-web` installer started as an update (`--updated`) without `--package-file` aborts (exit code 2), electron-updater rejects a web-installer update without a package for the app's arch or `ia32` before downloading it (`ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH`), and the NSIS updater installs an update whose manifest signature is not verified only when the ProductVersion of its installer is the update version (`ERR_UPDATER_INSTALLER_VERSION_MISMATCH`) _[`#10601`](https://github.com/electron-userland/electron-builder/pull/10601) [`03cf406`](https://github.com/electron-userland/electron-builder/commit/03cf4069991c1f3ea7b7af7756d3fa9f6754c2d1)_

### Minor Changes

- Feat(nsis): add `nsis.allowUnelevatedPerMachineUpdate` (off by default). For an assisted installer without `perMachine`, a silent update of a per-machine installation skips the UAC prompt only when the installed version was built with the option too and the user already holds every right the update uses: on the installation folder, its files and its parent, the `HKLM` install and Uninstall keys and their parent keys, and the all-users shortcuts. The installer and uninstaller check these rights without writing anything, and elevate as before when one is missing, when a per-user installation exists too, or for an interactive install or uninstall. Setting the option for a one-click or `perMachine` installer is a configuration error. _[`#10495`](https://github.com/electron-userland/electron-builder/pull/10495) [`f18cf20`](https://github.com/electron-userland/electron-builder/commit/f18cf2057d2a18e52da60be06f29b62623808cdc)_
- Feat: add `electron-builder sign-update-manifest <files..>` to re-sign an edited `latest*.yml` in place without rebuilding. Like `publish` it reads the project configuration (`-c` / `--config`, including `-c.updateManifest.signingKeyFile=...` overrides) and signs with the key(s) the build would use — `updateManifest.signingKey` / `signingKeyFile` per platform, then `ELECTRON_BUILDER_UPDATE_SIGN_KEY(_FILE)` — refusing, like a publishing build, signing keys outside an explicit `updateManifest.publicKey` unless `allowSigningKeyOutsideTrustList` is set, after validating the manifest shape and dropping the old `signature`/`signatures`, keeping every other field; `--verify` checks the existing signatures without writing, with the same check and outcomes as `electron-builder verify` (against `updateManifest.publicKey`, honoring `updateManifest: false` and `allowSigningKeyOutsideTrustList`, and never loading a signing key). Re-signing refuses a manifest whose `sha512` or `size` does not match a listed file (found next to the manifest or in the build output folder, by name or GitHub-safe name, as `electron-builder verify` finds it), since electron-updater rejects such a download; `--rehash` takes both from the files instead, for artifacts a release step changed after the build (for example Linux packages signed separately), and the docs' manual re-sign script does the same where electron-builder cannot run. A manifest that is a symlink is refused rather than followed. `electron-builder verify` now also finds a file a GitHub manifest lists by its safe name under its local name (spaces instead of `-`), so a file changed after the build is reported as changed rather than missing, and a listed file found by its name is no longer reported as matching because an unchanged copy of the original sits elsewhere in the output. `sign-update-manifest` likewise refuses a listed file it cannot find while the searched folders hold other files of the release, and signs without the check (with a warning) only when none are there. A missing key fails with an `InvalidConfigurationError`, and key material is never printed. An unreadable signing key file now fails with an `InvalidConfigurationError` naming its source instead of a raw `ENOENT`. _[`#10423`](https://github.com/electron-userland/electron-builder/pull/10423) [`94d4d46`](https://github.com/electron-userland/electron-builder/commit/94d4d46c57742a4d54ec350c2742a4ffe1c1535b)_
- Feat(toolsets): add the `archive` toolset (`xz`, `lzip`, GNU `tar`/`ar` and `bsdtar` on Linux x64/arm64/ia32 and macOS arm64/x64, plus `rpmbuild` from rpm 6.1.0 on Linux x64/arm64 and macOS arm64), put first on fpm's `PATH` on macOS and Linux and used for `tar.lz`. It replaces `toolsets.linuxToolsMac`; Intel macOS and 32-bit Linux build `rpm` with the host `rpmbuild`. A leftover `toolsets.linuxToolsMac` key fails config validation; remove it or use `toolsets.archive` _[`#10475`](https://github.com/electron-userland/electron-builder/pull/10475) [`a090dad`](https://github.com/electron-userland/electron-builder/commit/a090dad0003450400c5acbd771cd37c755096d6f)_
- Feat(updater): channel files (`latest*.yml`) are limited to 10 MiB, since they are parsed before anything verifies them: a larger one fails the update check with `ERR_UPDATER_RESPONSE_TOO_LARGE`. `maxUpdateInfoSize` in the publish configuration (written into `app-update.yml`) or `autoUpdater.maxUpdateInfoSize` sets the limit in bytes, or `0` for none. _[`#10508`](https://github.com/electron-userland/electron-builder/pull/10508) [`c79e07c`](https://github.com/electron-userland/electron-builder/commit/c79e07c3ede7c85e12aa9739856ecaee3d507299)_

### Patch Changes

- Fix: update the default `sevenZip` toolset to `1.1.0`. It bundles 7-Zip 26.05 (was 24.09), which picks up upstream security fixes including CVE-2025-11001 / CVE-2025-11002 (ZIP symlink path traversal), CVE-2025-55188 (symlink handling) and CVE-2026-14266 (XZ decoder heap overflow). Explicit `toolsets.sevenZip` pins (`1.0.0`, `1.0.1`) are unchanged _[`#10478`](https://github.com/electron-userland/electron-builder/pull/10478) [`3c7393b`](https://github.com/electron-userland/electron-builder/commit/3c7393ba796a28ed77580d2ecb40fc9796ceeaa8)_
- Fix(linux): update the default `appimage` toolset to `1.2.1`, the license-corrected re-release of `1.2.0` (which was flagged for missing license files and is removed as a pin). Its `mksquashfs` (squashfs-tools 4.7.5) links a pinned static zstd 1.5.7, so Linux and macOS hosts now build byte-identical AppImages. Explicit `toolsets.appimage` pins (`0.0.0`, `1.0.3`, `1.1.0`) are unchanged. A `toolsets.appimage: "1.2.0"` pin (the v27.0.0-alpha.14 default) now fails as an unknown version; move it to `"1.2.1"` or `"latest"` _[`#10490`](https://github.com/electron-userland/electron-builder/pull/10490) [`69d7e6b`](https://github.com/electron-userland/electron-builder/commit/69d7e6b760fcc045708c3499340ebfa3253a0fc9)_
- Docs: the `blockmap` option explains what a format switch costs (a differential update with electron-updater 7.0.0-alpha.14 and later; only a stored `app.asar` is downloaded whole once) and what `"v3"` means for compressed artifacts: the same 8/16/32 KiB blocks and data download as `"v2"`, with a smaller map fetched in parts. No change to what is built _[`#10497`](https://github.com/electron-userland/electron-builder/pull/10497) [`39db76f`](https://github.com/electron-userland/electron-builder/commit/39db76fc9034061769aaf87b02d020d60b00a254)_
- Fix(publish): `createPublisher` debug output names only the provider _[`#10534`](https://github.com/electron-userland/electron-builder/pull/10534) [`723b9ca`](https://github.com/electron-userland/electron-builder/commit/723b9cafaa14f18b80456e46d81f8a65f5de1e96)_
- Fix: read `file:///` custom toolset URLs as file URLs. Before, `"url": "file:///C:/tools/nsis-bundle.zip"` (the form `pathToFileURL` gives on Windows) was looked up as `/C:/tools/nsis-bundle.zip` and rejected as an invalid custom toolset on Windows, and a percent-encoded character such as `%20` for a space was not decoded on any platform. After, both resolve to the local file or directory. A path with `?` or `#` in it is still read as written. _[`#10504`](https://github.com/electron-userland/electron-builder/pull/10504) [`badab44`](https://github.com/electron-userland/electron-builder/commit/badab444466d539658204d57d20b64e396be26b4)_
- Docs(dmg): document the `dmg.window` defaults electron-builder applies, with a background image (derived from the image) and with `backgroundColor` _[`#10603`](https://github.com/electron-userland/electron-builder/pull/10603) [`b5a4e64`](https://github.com/electron-userland/electron-builder/commit/b5a4e64c2a0ce2fd2d2f1521a39efb0952e1ec94)_
- Refactor: resolve the build plan once and split `Packager.doBuild` into small steps; the electron-updater check and the build resolve the targets with the same function _[`#10488`](https://github.com/electron-userland/electron-builder/pull/10488) [`27b8978`](https://github.com/electron-userland/electron-builder/commit/27b89782d330a2ff375edfefa1e9c2a03797c108)_
- Fix: extracting a downloaded `.zip` (Electron, custom `electronDist` archives, toolsets) checks every write and every symlink target by real path, so symlinks inside the archive cannot chain together to write or point outside the extraction directory, and a file is never written through a symlink that already sits at its destination _[`#10595`](https://github.com/electron-userland/electron-builder/pull/10595) [`e41d6fe`](https://github.com/electron-userland/electron-builder/commit/e41d6fe470251d82cfee69641c076153016826c9)_
- Fix(updater): a redacted log or error message holds at most 16 fingerprints of sensitive values (such as those in the JSON body or the headers of an error response); further sensitive values are logged as `<redacted>`. The publish configuration keys of the build fingerprint every sensitive value, so configurations that differ in any of them get their own publisher and update info file _[`#10509`](https://github.com/electron-userland/electron-builder/pull/10509) [`36f0536`](https://github.com/electron-userland/electron-builder/commit/36f05367af6738459892e8cc7d5c93193c4c72e1)_
- Fix(linux): update the default `fpm` toolset to `2.3.1` (fpm 1.18.0, Ruby 3.4.12). Its Linux bundles link a static OpenSSL 3.5.9 instead of Debian buster's end-of-life OpenSSL 1.1.1, with the same glibc 2.28 floor. The archive name is now looked up per version, so an explicit `toolsets.fpm: "2.2.1"` pin still downloads the fpm 1.17.0 bundle, and an unknown version throws a configuration error _[`#10481`](https://github.com/electron-userland/electron-builder/pull/10481) [`36d06a7`](https://github.com/electron-userland/electron-builder/commit/36d06a74ac8cb0dcc3566cc2c3de87ad6f8227cb)_
- Fix(builder): the build warning and the `migrate-schema` advisory for a `generic` publish `url` with a query string state the same rule: electron-updater adds the feed query only to requests on the feed's origin, and sends a request or redirect to another origin only the request headers the app's `autoUpdater.crossOriginHeaders` keeps. Their suggested fixes include sending the credential as a request header that `autoUpdater.crossOriginHeaders` keeps for the origin that needs it. The warning names the query parameters, never their values, and both link https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin _[`#10568`](https://github.com/electron-userland/electron-builder/pull/10568) [`4e8d8cc`](https://github.com/electron-userland/electron-builder/commit/4e8d8cc8e414467ddbe9639c5f075d8f8be47247)_
- Fix(linux): escape the MIME type XML that deb, rpm and pacman install for file associations, using the same builder as AppImage and Flatpak. Multi-dot globs such as `tar.gz` are kept, and the deb/rpm/pacman `<comment>` is written only when `description` is set _[`#10594`](https://github.com/electron-userland/electron-builder/pull/10594) [`e510ce3`](https://github.com/electron-userland/electron-builder/commit/e510ce39f6257d606cae01807604ce286a6692d8)_
- Fix(msi): XML-escape subdirectory names and `menuCategory` in the legacy WiX bundle's inline directory syntax _[`#10592`](https://github.com/electron-userland/electron-builder/pull/10592) [`43dfe42`](https://github.com/electron-userland/electron-builder/commit/43dfe42364398577e1ca8eff8308a94caf261894)_
- Fix(nsis): the assisted installer and uninstaller drop the closing quote that an earlier installer kept in `InstallLocation`, so the install mode page no longer shows the previous installation as `(C:\Program Files\App")` _[`#10529`](https://github.com/electron-userland/electron-builder/pull/10529) [`42eb34f`](https://github.com/electron-userland/electron-builder/commit/42eb34fc6a22990762735e563227f4914074dc75)_
- Fix(nsis): with `installerDebugLogging`, the installer writes `install.log` to the installation directory. It turned logging on in `.onInit`, before the installation directory is set, so a one-click install wrote no log (and an install with an unquoted `/D=` kept one open there while the previous version's uninstaller ran). Logging now starts once the previous version is uninstalled, before the files are installed _[`#10628`](https://github.com/electron-userland/electron-builder/pull/10628) [`6062038`](https://github.com/electron-userland/electron-builder/commit/6062038d4608e90c47c471b22376ebef6b58a397)_
- Fix(nsis): read a quoted `/D=` argument without its closing quote, so an electron-updater `installDirectory` containing a space no longer leaves a `"` in `$INSTDIR` and the uninstall registry entries (a quote already stored in `InstallLocation` or `UninstallString` is dropped on the next install, so the old version is still found and removed) _[`#10527`](https://github.com/electron-userland/electron-builder/pull/10527) [`c08f4f3`](https://github.com/electron-userland/electron-builder/commit/c08f4f341b57cde0e16285b6a2f7af993394f9c7)_
- Fix(nsis): fail the build with a clear error when a file path written into the generated NSIS script contains a double quote, line break or NUL character _[`#10590`](https://github.com/electron-userland/electron-builder/pull/10590) [`00638ca`](https://github.com/electron-userland/electron-builder/commit/00638ca4100323f1071cf8bdd8fce40911e9f974)_
- Fix(nsis): update the default `nsis` toolset to `2.0.4` (NSIS 3.13 compiled from source, with the plugin and `elevate.exe` license files and the Unicode `nsisunz` fix). The release has two bundles, and electron-builder picks `nsis-bundle-3.13-log.tar.gz` (`makensis` and stubs compiled with `NSIS_CONFIG_LOG=yes`) when `installerDebugLogging` is on and `nsis-bundle-3.13.tar.gz` otherwise, so `installerDebugLogging` now works with the default toolset instead of needing a custom bundle. Pinning `toolsets.nsis` to `"1.2.1"` or `"0.0.0"` keeps the earlier bundles, which are not log-enabled. The uninstaller is still extracted from the installer without running it (no Wine needed on macOS and Linux) with the 2.0.4 stubs, which are built with MinGW and have more PE sections than the earlier ones _[`#10483`](https://github.com/electron-userland/electron-builder/pull/10483) [`134ca2a`](https://github.com/electron-userland/electron-builder/commit/134ca2a72a17cddc82df3456c877f2889882991c)_
- Fix(nsis): with `installerDebugLogging`, an update over an installed version installs: the uninstaller kept `install.log` open in the installation directory while an update moved that directory aside, so the update aborted (`Can't rename "…" to "…\old-install"`, exit code 2) once the installed version was built with the option. The uninstaller now leaves its open `install.log` in place (it stays in the installation directory, which only admins can write for a per-machine install), which also covers an installer started with `/D=` that logs there _[`#10627`](https://github.com/electron-userland/electron-builder/pull/10627) [`4be55d1`](https://github.com/electron-userland/electron-builder/commit/4be55d167bb4a25039c1f7fd62be4c562ab1b54b)_
- Fix: Windows signing now reads `ELECTRON_BUILDER_OFFLINE` through the shared offline-mode check, so `1` skips the timestamp server the same way `true` does; an empty value still keeps timestamping on, and the build warns once when it signs without a timestamp _[`#10588`](https://github.com/electron-userland/electron-builder/pull/10588) [`23c34f0`](https://github.com/electron-userland/electron-builder/commit/23c34f02cff0277fb681d78efc8843e865a7c615)_
- Fix(pkg): escape the app id, `mustClose` entries and resource paths written into `distribution.xml`, and attach `mustClose` to the app's bundle identifier so it applies when the app id contains characters the bundle id drops _[`#10593`](https://github.com/electron-userland/electron-builder/pull/10593) [`52ea3f1`](https://github.com/electron-userland/electron-builder/commit/52ea3f11d0828a1d0b9295cb9217c757020d2c11)_
- Fix(nsis): quote the app executable path when the portable launcher starts the extracted app, so a path containing spaces cannot resolve to a different executable _[`#10591`](https://github.com/electron-userland/electron-builder/pull/10591) [`5837f0e`](https://github.com/electron-userland/electron-builder/commit/5837f0e7df887b1402382176548d37b362aba466)_
- Feat(publish): `electron-builder publish -f` warns when it uploads update info (`latest*.yml`, a channel's `.yml`) or a file it lists: it states the rules electron-updater applies to them once, and names each uploaded file whose `size` or `sha512` differs from its update info, and update info that uses YAML aliases; `electron-builder verify` shares the same file comparison, now also checks nsis-web `packages`, says whether a same-named file's size or sha512 is stale, and fails update info that uses YAML aliases or is not valid YAML _[`#10582`](https://github.com/electron-userland/electron-builder/pull/10582) [`799da2f`](https://github.com/electron-userland/electron-builder/commit/799da2fe3f43fca4178348726261b23dc9af117b)_
- Fix: build each arch's own configured targets when the requested archs share one target list (e.g. `--win --x64 --ia32` with `win.target` set per arch), and stop the build from changing the requested `targets` _[`#10487`](https://github.com/electron-userland/electron-builder/pull/10487) [`ac10ea3`](https://github.com/electron-userland/electron-builder/commit/ac10ea3b4d69f8589d9f45df7b58ef07c0295241)_
- Fix(cli): `sign-update-manifest --verify` fails a manifest that uses YAML aliases, as `electron-builder verify` does, and re-signing such a manifest warns that it is written without them _[`#10631`](https://github.com/electron-userland/electron-builder/pull/10631) [`53632e1`](https://github.com/electron-userland/electron-builder/commit/53632e1710b145bc5c5107f4132bfa99bb932535)_
- Fix(snap): core18/core20/core22 snaps carry the library path (a configured `environment.LD_LIBRARY_PATH`, or the default one) in snap.yaml as `ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH`, and `command.sh` exports it as LD_LIBRARY_PATH with its empty entries dropped, so an unset `$SNAP_LIBRARY_PATH` or `$LD_LIBRARY_PATH` leaves no empty entry that makes the dynamic linker search the current directory _[`#10596`](https://github.com/electron-userland/electron-builder/pull/10596) [`c8c7caf`](https://github.com/electron-userland/electron-builder/commit/c8c7cafaabd5aa1ba18dd1ed8f14abf816020092)_
- Fix(squirrel-windows): update the default `squirrel` toolset to `1.2.1`. It bundles a pinned, checksum-verified 7-Zip 26.05 (now with native `7z-arm64`, selected only on arm64 Windows hosts; macOS and Linux hosts keep the x64 `7z.exe`, which Squirrel runs under Wine) and `nuget.exe` 7.9.0. An explicit `toolsets.squirrel: "1.1.1"` pin is unchanged _[`#10479`](https://github.com/electron-userland/electron-builder/pull/10479) [`26676a4`](https://github.com/electron-userland/electron-builder/commit/26676a44d4c5354a86ecdf3e62fdc1f29ffd356d)_
- Fix: do not pass publish credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `KEYGEN_TOKEN`, …) or `ELECTRON_BUILDER_UPDATE_SIGN_KEY` to signtool, osslsigncode and makensis; signing variables are still passed _[`#10586`](https://github.com/electron-userland/electron-builder/pull/10586) [`eb79e6d`](https://github.com/electron-userland/electron-builder/commit/eb79e6d0c20c4447df0a59ca29b9b2399cff8439)_
- Docs(toolsets): state that toolsets, their versions and what `"latest"` resolves to can be added, changed or removed in any release (minor or patch), not only in a major release _[`#10494`](https://github.com/electron-userland/electron-builder/pull/10494) [`f61686f`](https://github.com/electron-userland/electron-builder/commit/f61686fef3f5b5baae77fcc6ac813443a0c645da)_
- Fix(publish): each `latest*.yml` lists every artifact once. With several channels (`generateUpdatesFilesForAllChannels`) or publish configurations, the files of the second and later artifacts (for example the macOS `.dmg` after the `.zip`) were listed once per channel file and publish configuration _[`#10639`](https://github.com/electron-userland/electron-builder/pull/10639) [`c860f32`](https://github.com/electron-userland/electron-builder/commit/c860f32484f1dc34941c8ebf3daee9e51208ed44)_
- Feat(updater)!: reject plain http update requests and https-to-http redirects (except to a loopback host) with `ERR_UPDATER_INSECURE_FEED` unless the app sets `AppUpdater.allowInsecureFeed`, which is meant for development (`autoUpdater.allowInsecureFeed = !app.isPackaged`): a packaged app with it set logs a warning once, the first time it loads update info (an update check, or the validation of an update pending install at launch); the build warns when the feed written to `app-update.yml` (a generic or custom publish `url`, a github `protocol: "http"` or an s3 `endpoint` without `accelerate`) uses plain http to a host that is not loopback. With `allowInsecureFeed`, a server's authentication challenge on a request that is neither https nor to a loopback host is cancelled without emitting `login`. A redirect to a loopback host (http or https) from a URL that is not on one fails with `ERR_UPDATER_LOOPBACK_REDIRECT`, whatever `allowInsecureFeed` is; `ApiRequestOptions.redirectedFromNonLoopback` carries that through a redirect chain. https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https _[`#10566`](https://github.com/electron-userland/electron-builder/pull/10566) [`e955338`](https://github.com/electron-userland/electron-builder/commit/e9553386c90ce928795aa4ecceb62758b8fad685)_
- Fix: state the rule and link its migration section in the errors for disabled web-installer updates and a missing update-manifest signing key _[`#10576`](https://github.com/electron-userland/electron-builder/pull/10576) [`95c3acd`](https://github.com/electron-userland/electron-builder/commit/95c3acdd31295d383b42cedb92f76b2b9366e056)_
- Feat(publish): a build with an rpm target that writes update info warns once when a file of the app (app.asar, its unpacked files or the app directory; not `node_modules`, symlinks or files over 20 MB) contains `allowUnverifiedLinuxPackages = false` (or the minified `allowUnverifiedLinuxPackages=!1`) and the app ships an electron-updater that has the property. With it, electron-updater installs an rpm update only when dnf/yum or zypper verifies its GPG signature, and electron-builder does not sign Linux packages: sign the `.rpm` files after the build, then update their `sha512` and `size` in `latest-linux*.yml` and sign the manifest again, because signing changes the files. The same scan of the app files looks for `crossOriginHeaders`. The check never fails the build. See https://www.electron.build/docs/features/auto-update#allowunverifiedlinuxpackages _[`#10585`](https://github.com/electron-userland/electron-builder/pull/10585) [`ab86bb6`](https://github.com/electron-userland/electron-builder/commit/ab86bb6344d7bd84398616aa7beaeedeb5a13d6b)_
- Feat(publish): a build that writes `app-update.yml` for an app that ships an electron-updater requiring `autoUpdater.crossOriginHeaders` warns once when no file of the app (app.asar, its unpacked files or the app directory; not `node_modules`, symlinks or files over 20 MB) contains the string `crossOriginHeaders`. Without the property, electron-updater rejects every update check and download of the installed app with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED`. An app that bundles electron-updater into its own JavaScript contains the string anyway, so the check stays quiet for it. The check never fails the build. See https://www.electron.build/docs/migration/v27-runtime-changes#cross-origin-headers _[`#10584`](https://github.com/electron-userland/electron-builder/pull/10584) [`8457368`](https://github.com/electron-userland/electron-builder/commit/8457368b40913ac692574571f43459471b670713)_
- Fix(win): update the default `winCodeSign` toolset to `1.3.3`. The Linux `osslsigncode` now ships its own OpenSSL 3.5 and libp11's PKCS#11 provider, so signing Windows artifacts on Linux no longer fails with "libcrypto.so.1.1: cannot open shared object file" on distros without OpenSSL 1.1 (Ubuntu 22.04 and later). `osslsigncode` is updated to 2.14 on all platforms and the .NET runtime used by Azure Trusted Signing under Wine to 8.0.33; the .NET runtime asset is now looked up per version, so explicit `1.3.0` / `1.3.1` pins keep downloading their own 8.0.28 runtime _[`#10482`](https://github.com/electron-userland/electron-builder/pull/10482) [`8ce2357`](https://github.com/electron-userland/electron-builder/commit/8ce2357fd531cfcc6d0bb3948299c1ef5faa21a9)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`39db76f`](https://github.com/electron-userland/electron-builder/commit/39db76fc9034061769aaf87b02d020d60b00a254) [`96b222f`](https://github.com/electron-userland/electron-builder/commit/96b222f2f678934b4131895fadcb002dc0fc2021) [`13d953d`](https://github.com/electron-userland/electron-builder/commit/13d953d8dab5d1bd5af340363e3df160ac413efd) [`bfd6405`](https://github.com/electron-userland/electron-builder/commit/bfd6405fa27b28c6ea6e7551a2e82a9f387d151f) [`e955338`](https://github.com/electron-userland/electron-builder/commit/e9553386c90ce928795aa4ecceb62758b8fad685) [`f76b70d`](https://github.com/electron-userland/electron-builder/commit/f76b70d5b36ba4b48fdbb0f22dcafa7b586c9cbf) [`d699bdf`](https://github.com/electron-userland/electron-builder/commit/d699bdffd37afc59221b7bf38fc554afef405179) [`0c9c7e7`](https://github.com/electron-userland/electron-builder/commit/0c9c7e7879f605842d38d97b5de153b8f1dc2227) [`c63f98a`](https://github.com/electron-userland/electron-builder/commit/c63f98a018151b4d12688214c9def75f9118ef6d) [`be288a8`](https://github.com/electron-userland/electron-builder/commit/be288a8739f2a2fd34c7c338115ccff29f78f0ad) [`e4ac7ae`](https://github.com/electron-userland/electron-builder/commit/e4ac7aeb82d55a89d66c6432f64b20dc11fcf8c8) [`141bb9b`](https://github.com/electron-userland/electron-builder/commit/141bb9b2ca86de21e85d616279f5b1fb15f95270) [`c5b5895`](https://github.com/electron-userland/electron-builder/commit/c5b5895973528155285b3f24b82fa67d6d82cb36) [`36f0536`](https://github.com/electron-userland/electron-builder/commit/36f05367af6738459892e8cc7d5c93193c4c72e1) [`23c34f0`](https://github.com/electron-userland/electron-builder/commit/23c34f02cff0277fb681d78efc8843e865a7c615) [`cdd9f7e`](https://github.com/electron-userland/electron-builder/commit/cdd9f7ec77007cdc9657b9f9faa0be2000564d59) [`3f7126f`](https://github.com/electron-userland/electron-builder/commit/3f7126fb3d664983dd84c8ea95d352e996c8bb8b) [`0afbb44`](https://github.com/electron-userland/electron-builder/commit/0afbb44c36521974620174ea9a57a573a8ed1862) [`2a5a06f`](https://github.com/electron-userland/electron-builder/commit/2a5a06f6cfc6fbf78880e38b379988848432721c) [`94d4d46`](https://github.com/electron-userland/electron-builder/commit/94d4d46c57742a4d54ec350c2742a4ffe1c1535b) [`802f7ab`](https://github.com/electron-userland/electron-builder/commit/802f7abff53ada423be0524eab6e8c198ccb23ea) [`f1d7e4b`](https://github.com/electron-userland/electron-builder/commit/f1d7e4b9194989ef31ba81de9ca9d07a0912f876) [`26676a4`](https://github.com/electron-userland/electron-builder/commit/26676a44d4c5354a86ecdf3e62fdc1f29ffd356d) [`c79e07c`](https://github.com/electron-userland/electron-builder/commit/c79e07c3ede7c85e12aa9739856ecaee3d507299) [`ab396ea`](https://github.com/electron-userland/electron-builder/commit/ab396eaac978c1b85d63f6b7a85c77439168d53d) [`4e8d8cc`](https://github.com/electron-userland/electron-builder/commit/4e8d8cc8e414467ddbe9639c5f075d8f8be47247) [`e955338`](https://github.com/electron-userland/electron-builder/commit/e9553386c90ce928795aa4ecceb62758b8fad685) [`1e3a367`](https://github.com/electron-userland/electron-builder/commit/1e3a367d73cf8876a8f1a797be14cc603a5e5c52) [`ab86bb6`](https://github.com/electron-userland/electron-builder/commit/ab86bb6344d7bd84398616aa7beaeedeb5a13d6b)

</small>

- `builder-util-runtime@10.0.0-alpha.14`
- `dmg-builder@27.0.0-alpha.15`
- `builder-util@27.0.0-alpha.15`
- `electron-publish@27.0.0-alpha.15`
- `electron-builder-squirrel-windows@27.0.0-alpha.15`

</details>

## 27.0.0-alpha.14
### Major Changes

- Feat(msi): build `msi` and `msiWrapped` installers with WiX 3.14.1 (`toolsets.wix`), native arm64 MSIs (#10354) _[`#10404`](https://github.com/electron-userland/electron-builder/pull/10404) [`dacb1ec`](https://github.com/electron-userland/electron-builder/commit/dacb1ece71d6ec1725e6d82ad05b2521e0e32d83)_

  BREAKING CHANGE: `toolsets.wix` unset or `"latest"` (= `"2.0.0"`) builds `msi` and `msiWrapped` installers with WiX 3.14.1, which produces a native `Arm64` MSI for `arm64` builds. `toolsets.wix: "0.0.0"` keeps the previous WiX 4.0.0.5512 preview bundle, which packages an arm64 app in an x64 MSI. The WiX 3 project uses the WiX 3 namespace, nested `Directory` elements (also for a nested `menuCategory`) and explicit ids for files in subdirectories; it keeps the upgrade code, install paths and file layout. An `msiProjectCreated` hook that inserts elements of a WiX 4 extension namespace must use the WiX 3 one (for example `http://schemas.microsoft.com/wix/UtilExtension`) or pin `"0.0.0"`; with WiX 3, a project that still declares a WiX 4 namespace after the hook fails the build with an `InvalidConfigurationError` that names it. A custom bundle (`{ url, checksum }`) must have the WiX 3 layout.

### Minor Changes

- Feat: binary, range-fetchable `.blockmap` format, chosen from `electronUpdaterCompatibility` (default raised to `>=7`). The block map published next to NSIS installers and macOS update zips is read by the electron-updater already installed in the users' apps, so its format follows the declared range: a range of electron-updater 7 and later (the new default) writes the binary map, a range that includes earlier versions writes the gzipped JSON map, with a once-per-build warning. The new `blockmap` option, `"v2" | "v3" | "latest"`, overrides the choice: `"v2"` is the JSON map (format version 2), `"v3"` the binary map (failing the build when the range includes electron-updater before 7), `"latest"` the newest format the range allows. The build also fails when the app's own electron-updater dependency is outside `electronUpdaterCompatibility`, e.g. electron-updater 6 with the default `>=7`: upgrade it, or set `electronUpdaterCompatibility: ">=6"` to keep the JSON map. _[`#10312`](https://github.com/electron-userland/electron-builder/pull/10312) [`c983462`](https://github.com/electron-userland/electron-builder/commit/c98346245aed022560e58bc7d435a6f9d04f5a78)_

  The binary map is uncompressed with fixed-size tables (header, content-defined super-groups of groups, content-defined groups of blocks, 10-byte per-block records, with 8-byte hashes at every level). electron-updater fetches the header and super-group table with one `Range` request, matches super-groups against its cached previous map, fetches only the group entries of the super-groups that changed, matches those groups and fetches only the records of the groups that changed, verifies every hash, then runs the existing block-level plan and download pipeline. If that range fetch fails, it downloads the new map with a plain GET and stays differential. Because the map cost grows with the change rather than with the installer, the stored `app.asar` region (`nsis.differentialPackage: "store-asar"`, ideally with `asar.contentAlignment`) uses 512 B / 1 KiB / 2 KiB blocks and a block boundary at every packed file, and the 7z header of a differential-aware package is stored as is (`-mhc=off`) and chunked into its own small blocks, so a changed CRC no longer re-downloads the trailing block of the package (5–30 KB on every update). Builds that write the JSON map keep packages and block maps byte-for-byte as before. electron-updater tells the formats apart by the file's first bytes, so there is no extra artifact and `latest.yml` is unchanged. Installs still on electron-updater 6 download the first release with a binary map in full once; the update brings an updater that reads it. A format change between two releases costs the same one-time full download, logged once at `info`. Block maps embedded in an artifact (AppImage, NSIS web installer packages) stay JSON. A binary `.blockmap` is uploaded to S3 as `application/octet-stream`.

  electron-updater additionally downloads through COPY gaps smaller than 8 KiB between two changed ranges on single-range hosts such as GitHub and S3 (one request per range there makes re-downloading a few KiB cheaper than an extra request), only up to 256 B on hosts that serve `multipart/byteranges`, and caps `multipart/byteranges` requests at 200 ranges (Apache's `MaxRanges` default; larger `Range` headers exceed common 8 KB header limits).

### Patch Changes

- Fix(linux): update the default `appimage` toolset to `1.2.0`. Its `mksquashfs` (squashfs-tools 4.7.5) links a pinned static zstd 1.5.7, so Linux and macOS hosts now build byte-identical AppImages. Explicit `toolsets.appimage` pins (`0.0.0`, `1.0.3`, `1.1.0`) are unchanged _[`#10473`](https://github.com/electron-userland/electron-builder/pull/10473) [`e246f99`](https://github.com/electron-userland/electron-builder/commit/e246f99bf827890dfb8d75d5fa9f5b1384f49008)_
- Fix(blockmap): check the app's electron-updater against the `electronUpdaterCompatibility` of every platform the build targets, instead of passing when any declared range includes it (e.g. `win.electronUpdaterCompatibility: ">=6"` no longer lets a macOS build with the default `>=7` write binary block maps for an app on electron-updater 6). Where the build writes binary block maps (an NSIS installer, a macOS zip target), electron-updater 7.0.0-alpha.0 to 7.0.0-alpha.12, which cannot read them, fail the build; an electron-updater bundled from `devDependencies`, or from the development package.json of a two package.json project, is checked like one in `dependencies`. The `publish` and `verify` commands, which write no update files, no longer check it against `electronUpdaterCompatibility`. An NSIS installer with a JSON (`"v2"`) block map no longer reads the asar and 7z archive headers that only the binary (`"v3"`) map uses. _[`#10485`](https://github.com/electron-userland/electron-builder/pull/10485) [`24c9ead`](https://github.com/electron-userland/electron-builder/commit/24c9ead5a5adb014ed8e973b011443ec7d70b685)_
- Fix(nsis): skip the assisted installer's license page on the first visit in the elevated inner instance only if it was accepted in the outer instance. Keep the license visible when elevation occurs before any pages are shown, and preserve Back navigation. _[`#10377`](https://github.com/electron-userland/electron-builder/pull/10377) [`b66a4e1`](https://github.com/electron-userland/electron-builder/commit/b66a4e178b74a4e7e7d02d5df6960a380669565f)_
- Fix(rpm): build RPMs without /usr/lib/.build-id links and with v4 package format so output is the same on every build host (#10471) _[`#10472`](https://github.com/electron-userland/electron-builder/pull/10472) [`60ce3ed`](https://github.com/electron-userland/electron-builder/commit/60ce3ed123d83f3cd73d6532bda31148f4b3b9d5)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`c983462`](https://github.com/electron-userland/electron-builder/commit/c98346245aed022560e58bc7d435a6f9d04f5a78) [`4152802`](https://github.com/electron-userland/electron-builder/commit/41528020456f5483bad2ed8d640e9e53c5193ed4)

</small>

- `builder-util-runtime@10.0.0-alpha.13`
- `electron-publish@27.0.0-alpha.14`
- `electron-builder-squirrel-windows@27.0.0-alpha.14`
- `dmg-builder@27.0.0-alpha.14`
- `builder-util@27.0.0-alpha.14`

</details>

## 27.0.0-alpha.13
### Major Changes

- Feat(signing)!: `forceCodeSigning` verifies signatures and fails when notarization, update-manifest signing or any signing step is skipped (also on pull-request builds), signed update manifests are read back before they are written, and the new `electron-builder verify` command checks built output (#10429). See https://www.electron.build/docs/migration/v27-build-changes#forcecodesigning-covers-notarization-and-update-manifests _[`#10440`](https://github.com/electron-userland/electron-builder/pull/10440) [`046f936`](https://github.com/electron-userland/electron-builder/commit/046f9365cf923a22dc1504297702b3625ed473fb)_
- Feat(win)!: a missing `publisherName` fails Windows update signature verification closed. _[`#10380`](https://github.com/electron-userland/electron-builder/pull/10380) [`674e18d`](https://github.com/electron-userland/electron-builder/commit/674e18dd3e6d2720c46b42ce309cac83ae760e14)_

  - **electron-updater**: an NSIS update is rejected with `ERR_UPDATER_INVALID_SIGNATURE` when `app-update.yml` (or `dev-app-update.yml` / the `updateConfigPath` file) has no `publisherName`. A custom `verifyUpdateFileAuthenticodeSignature` / `verifyUpdateCodeSignature` is never called without a `publisherName`. The only opt-out is `verifyUpdateCodeSignature: false` in `app-update.yml`, which electron-builder writes for `win.verifyUpdateCodeSignature: false`; verification is then skipped with one warning per updater. An app with no update config file at all (no `app-update.yml` / `dev-app-update.yml`, e.g. one that only uses `setFeedURL`) is not verified: its feed is configured by the developer.
  - **app-builder-lib**: a Windows build that writes `app-update.yml` (`nsis`, `nsis-web` or `electronUpdaterAware` `appx` with a publish configuration of any provider, including one inferred from a GitHub `repository`) fails with `InvalidConfigurationError` while `win.verifyUpdateCodeSignature` is enabled and no `publisherName` resolves: `win.sign: false` / `null`, no code signing certificate, or `win.sign.publisherName: null`, which is not an opt-out. Sign the build, set `win.sign.publisherName` (e.g. `win.sign: { type: "signtool", publisherName: [...] }` when signing outside electron-builder), or set `win.verifyUpdateCodeSignature: false`, which writes `verifyUpdateCodeSignature: false` (and no `publisherName`) into `app-update.yml`. A `publisherName` in the `publish` configuration must be a distinguished name too, and `verifyUpdateCodeSignature` must not be set there.
  - **builder-util-runtime**: `PublishConfiguration` has the private, Windows-only `verifyUpdateCodeSignature` field.
  - **electron-builder**: `migrate-schema` prints an advisory for `win.sign: false` / `null` or `win.sign.publisherName: null` without `win.verifyUpdateCodeSignature: false`.

  See https://www.electron.build/docs/migration/v27-build-changes#missing-publishername-fails-update-verification
- Feat(mac)!: `mac.notarize: true` requires notarization: a build without notarization credentials fails with an `InvalidConfigurationError`, at build start on a macOS host and when notarizing. Left unset, notarization runs when the credentials are set and is skipped with a warning otherwise. See https://www.electron.build/docs/migration/v27-build-changes#mac-notarize-true-requires-credentials _[`#10444`](https://github.com/electron-userland/electron-builder/pull/10444) [`145b373`](https://github.com/electron-userland/electron-builder/commit/145b373ec18228f0bf531880f81577ff17c2fa28)_
- Feat(publish)!: `electron-builder publish -f` checks every update manifest (`latest*.yml`) before it uploads anything: an unsigned manifest is refused unless `updateManifest: false`, and with `updateManifest.publicKey` set the manifest must be signed by one of those keys (another key only with `allowSigningKeyOutsideTrustList`, which warns). Without `publicKey` it warns, and fails under `forceCodeSigning`. See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required _[`#10444`](https://github.com/electron-userland/electron-builder/pull/10444) [`145b373`](https://github.com/electron-userland/electron-builder/commit/145b373ec18228f0bf531880f81577ff17c2fa28)_
- Feat(win)!: require every `publisherName` entry to be a distinguished name (DN) (e.g. `"CN=My Company, O=My Company, C=US"`). An explicit `win.sign.publisherName` with an entry that is not a DN (e.g. a bare name) now fails the build with `InvalidConfigurationError` on every signing route (`signtool`, `hsm`, `pkcs11`, a custom `sign` hook, `azure`) before anything is signed, because electron-updater 7 never matches such an entry; `publisherName: null` still opts out. Without `publisherName`, the build now writes `CN=<common name>` of the certificate to `app-update.yml` instead of the bare Common Name, with the value quoted the way Windows quotes it in the subject electron-updater matches against, so a renewed certificate with the same CN keeps updates working (set a fuller DN explicitly for a stricter pin); the build-time checks of an explicit `publisherName` read the subject in the format Windows reports it (e.g. `S=` for the state). `electron-builder migrate-schema` prints an advisory for an entry that is not a DN. See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-must-be-a-distinguished-name _[`#10380`](https://github.com/electron-userland/electron-builder/pull/10380) [`674e18d`](https://github.com/electron-userland/electron-builder/commit/674e18dd3e6d2720c46b42ce309cac83ae760e14)_
- Feat(squirrel)!: `squirrelWindows.msi: true` warns that the MSI Squirrel.Windows builds embeds `Setup.exe` before electron-builder signs it, and fails under `forceCodeSigning`, pointing at the `msi` target for a signed MSI. See https://www.electron.build/docs/migration/v27-build-changes#forcecodesigning-covers-notarization-and-update-manifests _[`#10444`](https://github.com/electron-userland/electron-builder/pull/10444) [`145b373`](https://github.com/electron-userland/electron-builder/commit/145b373ec18228f0bf531880f81577ff17c2fa28)_

### Minor Changes

- Feat(updater)!: Windows update signature verification fails closed — electron-updater installs an NSIS update only when PowerShell (`Get-AuthenticodeSignature`) verifies it: an update it cannot verify (PowerShell cannot be started or run, times out, or prints unreadable output) is rejected with `ERR_UPDATER_SIGNATURE_UNVERIFIABLE`, and a Windows catalog signature is rejected as invalid unless the app opts in with the new `NsisUpdater.allowCatalogSignature` (default `false`; when `true`, a valid catalog signature is accepted with a warning only when its signer matches `publisherName`). A release can allow it instead with the new `win.allowCatalogSignature` build option (default `false`), which writes `allowCatalogSignature: true` into the `latest.yml` of the `nsis` and `nsis-web` targets; electron-updater honors it only when that manifest's signature was verified against a trusted key (`updateManifestPublicKey`) and ignores it with a warning otherwise. The manifest signature covers it as an extra `allowCatalogSignature:true` line of the `EBUM1` payload only when it is `true`, so manifests without it canonicalize and verify exactly as before, and changing it for a published release means re-signing or republishing `latest.yml`; a signed manifest with a non-boolean `allowCatalogSignature` is rejected. electron-updater 7.0.0-alpha.8 to alpha.11 installs with an update key configured reject a signed manifest that sets it (`ERR_UPDATER_MANIFEST_SIGNATURE_INVALID`), the same way alpha.8 treats a signed `files[].blockMapUrl`. `UpdateInfoAndProvider` gains `manifestSignatureVerified`, and `BaseUpdater.verifyInstallerSignatureOnLaunch` receives the update info the cached installer was matched against. PowerShell is started by absolute path, the installer path is passed in an environment variable, and non-ASCII output is escaped instead of setting a console encoding, so verification works under PowerShell Constrained Language Mode (fixing 7.0.0-alpha.8 to alpha.10). The build-time installer check uses the same invocation. builder-util-runtime adds `prepareAuthenticodeSignatureExec` and `POWERSHELL_ASCII_ESCAPE_FUNCTION`. Migration: where PowerShell may be blocked (AppLocker / WDAC), assign a native `verifyUpdateFileAuthenticodeSignature` in your first electron-updater 7 release — see https://www.electron.build/docs/migration/v27-runtime-changes#windows-update-signature-verification-fails-closed _[`#10416`](https://github.com/electron-userland/electron-builder/pull/10416) [`8366dc6`](https://github.com/electron-userland/electron-builder/commit/8366dc690ba5bc453c45f6ebbb8f8ad3561521df)_

### Patch Changes

- Fix(linux): AppImage only writes `app-update.yml` itself for a prepackaged app (afterPack already wrote the same file otherwise), and then first waits for the tar.*/zip/7z archive of that app directory, so those archives never pick up the file halfway _[`#10439`](https://github.com/electron-userland/electron-builder/pull/10439) [`169c5bb`](https://github.com/electron-userland/electron-builder/commit/169c5bbcbac1f25254381ee8016a958602f3af2a)_
- Fix(appx): derive the AppX/MSIX `Publisher` from the signing certificate subject in the format Windows reports it (`, `-separated, `S` for the state), so MakeAppx accepts a certificate whose subject has more than a CN _[`#10380`](https://github.com/electron-userland/electron-builder/pull/10380) [`674e18d`](https://github.com/electron-userland/electron-builder/commit/674e18dd3e6d2720c46b42ce309cac83ae760e14)_
- Fix(win): build-time Windows PowerShell, including the signature read-back of `forceCodeSigning` and the `publisherName` check, is always resolved through `toolsets.executables` (default: the in-box Windows PowerShell under `SystemRoot`), so a configured `toolsets.executables.powershell` is used without reading `SystemRoot`. _[`#10453`](https://github.com/electron-userland/electron-builder/pull/10453) [`ed05bd0`](https://github.com/electron-userland/electron-builder/commit/ed05bd0f734dd3b898b9c43c81abd56c08d242ef)_
- Fix(nsis): treat PowerShell as available for the running-app check only when its capability probe returns the sentinel exit code 37, so Wine's (and CrossOver's) `powershell.exe` stub, which runs nothing and exits with 0, falls back to `tasklist` instead of reporting the app as running and looping on the "cannot be closed" dialog _[`#10442`](https://github.com/electron-userland/electron-builder/pull/10442) [`0fa7237`](https://github.com/electron-userland/electron-builder/commit/0fa7237a3d68ecc91025d9c748fbf856362605e4)_
- Fix(linux): deb/rpm/pacman write `app-update.yml`, `package-type` and `apparmor-profile` into the app directory they package (another arch's with `linux.defaultArch` set before), after waiting for the tar.*/zip/7z archive of that directory, so those archives never pick up the files halfway _[`#10437`](https://github.com/electron-userland/electron-builder/pull/10437) [`4329ef6`](https://github.com/electron-userland/electron-builder/commit/4329ef6ffd96d4029db7d234377295b0eec8e944)_
- Docs(mac): say that Electron's default `Info.plist` already enables `NSAllowsArbitraryLoads` and that only an explicit `false` in `extendInfo` turns it off (`null` doesn't remove the key); follow-up to #10353. _[`#10403`](https://github.com/electron-userland/electron-builder/pull/10403) [`862437f`](https://github.com/electron-userland/electron-builder/commit/862437ff62e30d88c29ba112dd2f6b5a16c42183)_
- Fix(mac): a custom `mac.sign` signer is called also when no keychain identity is found (with no identity, and a log line saying so); for a MAS app, whose installer needs a keychain identity, it is skipped with a warning unless `forceCodeSigning` is set. And `mas.forceCodeSigning` / `masDev.forceCodeSigning` apply to the `mas` / `mas-dev` targets, cascading over `mac` like every other option. _[`#10444`](https://github.com/electron-userland/electron-builder/pull/10444) [`145b373`](https://github.com/electron-userland/electron-builder/commit/145b373ec18228f0bf531880f81577ff17c2fa28)_
- Fix: `${env.NAME}` macros now expand when the variable name contains a digit, such as `${env.S3_BUCKET}`. Before, the macro was left in the value as is, for example in `artifactName`, `directories.output` or a publish configuration, and an undefined variable with a digit in its name did not raise ERR_ELECTRON_BUILDER_ENV_NOT_DEFINED _[`#10435`](https://github.com/electron-userland/electron-builder/pull/10435) [`b086ae7`](https://github.com/electron-userland/electron-builder/commit/b086ae79116b793c90a1ca785ca17628e5d064dc)_
- Fix: electron-builder starts `codesign`, `stapler`, `pkgutil` and Windows PowerShell by absolute path, from `toolsets.executables` or their default locations, for the signature checks of `forceCodeSigning` and `electron-builder verify`, for re-signing the Electron framework after embedding the ASAR integrity digest and for reading the Team ID of nested binaries; the keychain it creates trusts the configured `codesign` and `productbuild`. New `toolsets.executables` keys: `stapler` (located with `/usr/bin/xcrun --find stapler` by default) and `pkgutil` (`/usr/sbin/pkgutil` by default). The signature checks pass `mac.sign.strictVerify` to `codesign --verify` as `true`, `false` or a comma-separated list of the `--strict` keywords `all`, `symlinks` and `sideband`; another value is a configuration error. Reading an Authenticode signature back starts PowerShell without the build's credential variables. `electron-builder verify` uses public keys only: without a packaged app's trust list it verifies update manifests against `updateManifest.publicKey`, and reports them as unverifiable when that is not set; it never loads a signing key. It honors `mas.sign` / `masDev.sign` opt-outs for Mac App Store apps, reads only the app output directories of the targets, and reads an app's `app-update.yml` only as a file inside the app, reporting one that is a symlink out of the app, invalid YAML or not a mapping as a failed check. The Team ID of a signing identity name is parsed in linear time. _[`#10440`](https://github.com/electron-userland/electron-builder/pull/10440) [`046f936`](https://github.com/electron-userland/electron-builder/commit/046f9365cf923a22dc1504297702b3625ed473fb)_
- Docs: split the v27 breaking-changes page into config, build, runtime and developer pages, point the migration links in build and updater messages at the page each change moved to, and add links to the v27 messages that had none _[`#10421`](https://github.com/electron-userland/electron-builder/pull/10421) [`b5e144d`](https://github.com/electron-userland/electron-builder/commit/b5e144dfeea1e0e8eaa13aec151457227ee4d7d5)_
- Fix(squirrel): wait for the zip/7z archive of the same app directory (whatever its arch) to finish before Squirrel.Windows writes its execution stub and re-signs the app exe in it _[`#10432`](https://github.com/electron-userland/electron-builder/pull/10432) [`9cc8cd6`](https://github.com/electron-userland/electron-builder/commit/9cc8cd65b4f487ee30c2fd40324307d7c10c3a4f)_
- Electron-builder starts the host programs it uses only from an absolute path, never by looking up a name on `PATH`: PowerShell, Wine, Mono (Squirrel.Windows on macOS and Linux), `prlctl`, `productbuild`, `pkgbuild`, `codesign`, `hdiutil`, `tiffutil`, `sips`, `actool`, `zip`, `notarytool` (passed to `@electron/notarize` as `notarytoolPath`, located with `/usr/bin/xcrun` by default), `lzip`, `snapcraft`, `flatpak` and `flatpak-builder`. Each comes from its default install locations or from the new `toolsets.executables` map, whose entries are `file://` URIs, or lists of them, that replace the defaults for that program. Child processes started without an explicit environment get no credential variables on Windows either, and `snapcraft upload` gets the store credentials but no other secret. The NSIS installer starts `tasklist` and `taskkill` from `$SYSDIR` (and passes the force flag in per-machine mode), the AppImage launcher runs the dialog tool it checked by its absolute path, and electron-updater on macOS starts `/usr/sbin/sysctl` and `/usr/bin/uname`. _[`#10430`](https://github.com/electron-userland/electron-builder/pull/10430) [`b98e1f2`](https://github.com/electron-userland/electron-builder/commit/b98e1f2910edaa14b554e603d3ff509c8b04ccf2)_
- Start system tools by absolute path instead of looking them up on `PATH`: Windows PowerShell from `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (for Windows code signing, package-manager commands and `create-self-signed-cert`), PowerShell 7 from `%ProgramFiles%\PowerShell\7\pwsh.exe` on Windows and from the install location of Microsoft's package on macOS and Linux, `prlctl` from the Parallels Desktop install location, and the host Wine (`toolsets.wine: "system"`, the default) from its fixed install locations. `SystemRoot` and `ProgramFiles` must be drive-absolute paths. _[`#10422`](https://github.com/electron-userland/electron-builder/pull/10422) [`a7f005c`](https://github.com/electron-userland/electron-builder/commit/a7f005ce837df409cc7cf9049e3eff74a2d5a503)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`ed05bd0`](https://github.com/electron-userland/electron-builder/commit/ed05bd0f734dd3b898b9c43c81abd56c08d242ef) [`6393d7a`](https://github.com/electron-userland/electron-builder/commit/6393d7ae75d15da5147691b135c5bcc7aa520f35) [`5028cb3`](https://github.com/electron-userland/electron-builder/commit/5028cb37a21b8bdd6d9447e858eacfb8e3834004) [`046f936`](https://github.com/electron-userland/electron-builder/commit/046f9365cf923a22dc1504297702b3625ed473fb) [`2d97c85`](https://github.com/electron-userland/electron-builder/commit/2d97c85e3e3e63aade6497923d3012ce0569e414) [`955cd00`](https://github.com/electron-userland/electron-builder/commit/955cd00bd32f4dff0fd5f120b5c7bdad92ea1d7f) [`674e18d`](https://github.com/electron-userland/electron-builder/commit/674e18dd3e6d2720c46b42ce309cac83ae760e14) [`2d97c85`](https://github.com/electron-userland/electron-builder/commit/2d97c85e3e3e63aade6497923d3012ce0569e414) [`674e18d`](https://github.com/electron-userland/electron-builder/commit/674e18dd3e6d2720c46b42ce309cac83ae760e14) [`ed05bd0`](https://github.com/electron-userland/electron-builder/commit/ed05bd0f734dd3b898b9c43c81abd56c08d242ef) [`ed05bd0`](https://github.com/electron-userland/electron-builder/commit/ed05bd0f734dd3b898b9c43c81abd56c08d242ef) [`046f936`](https://github.com/electron-userland/electron-builder/commit/046f9365cf923a22dc1504297702b3625ed473fb) [`b5e144d`](https://github.com/electron-userland/electron-builder/commit/b5e144dfeea1e0e8eaa13aec151457227ee4d7d5) [`9cc8cd6`](https://github.com/electron-userland/electron-builder/commit/9cc8cd65b4f487ee30c2fd40324307d7c10c3a4f) [`f0dd663`](https://github.com/electron-userland/electron-builder/commit/f0dd663074bba64d547fdc75cb414c5a087d1efa) [`145b373`](https://github.com/electron-userland/electron-builder/commit/145b373ec18228f0bf531880f81577ff17c2fa28) [`8366dc6`](https://github.com/electron-userland/electron-builder/commit/8366dc690ba5bc453c45f6ebbb8f8ad3561521df) [`b98e1f2`](https://github.com/electron-userland/electron-builder/commit/b98e1f2910edaa14b554e603d3ff509c8b04ccf2) [`a7f005c`](https://github.com/electron-userland/electron-builder/commit/a7f005ce837df409cc7cf9049e3eff74a2d5a503)

</small>

- `builder-util@27.0.0-alpha.13`
- `builder-util-runtime@10.0.0-alpha.12`
- `dmg-builder@27.0.0-alpha.13`
- `electron-publish@27.0.0-alpha.13`
- `electron-builder-squirrel-windows@27.0.0-alpha.13`

</details>

## 27.0.0-alpha.12
### Major Changes

- Feat!: add `fileOptions.excludedExts` (root and per platform, a list or a single string such as `-c.fileOptions.excludedExts=default`) to configure the file extensions excluded from the app files and the copied `node_modules` — `"default"` is the built-in list, which now includes `pdb`, any other entry adds an extension, and `"!ext"` removes one (a list of removals only, such as `["!pdb"]`, is rejected: write `["default", "!pdb"]`; an invalid list fails the build when the configuration is validated, at the root and in every platform section); a later layer's list replaces an earlier one instead of being merged with it (`extends` child, programmatic or `-c` configuration, platform section, `mas` / `masDev`); a `files` pattern that names an excluded extension (e.g. `native/addon.pdb`) re-includes only the files it matches. BREAKING: removed the `includePdb` option — `electron-builder migrate-schema` rewrites `includePdb: true` to `"fileOptions": { "excludedExts": ["default", "!pdb"] }` and `includePdb: false` to `"fileOptions": { "excludedExts": ["default"] }`. _[`#10339`](https://github.com/electron-userland/electron-builder/pull/10339) [`0b508ab`](https://github.com/electron-userland/electron-builder/commit/0b508abc19243c7309931c693f7b91bc66d62fb9)_
- Feat(s3)!: explicit AWS credential sources for S3 publishing via the new `awsCredentials` option (restores shared config / IAM Identity Center profiles, #10054) _[`#10257`](https://github.com/electron-userland/electron-builder/pull/10257) [`46be1f4`](https://github.com/electron-userland/electron-builder/commit/46be1f48e51a59b846ca76e631fc9e4e33348fb5)_

  - `awsCredentials.source` is required to publish (no default, no implicit credentials).
  - `awsCredentials.source: "env"` reads only `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`, or the variable names given in `awsCredentials.env`.
  - `awsCredentials.source: "profile"` with `profile` (plus optional `credentialsFile` / `configFile`) reads a named profile from the shared config and credentials files: static keys, IAM Identity Center (SSO), `credential_process` and assume-role. The AWS SDK providers are loaded lazily, only for non-static profiles, and are given explicit paths. Assume-role hops use an explicitly configured STS client (named profile's region, no configured endpoint URLs). `credential_source` and web identity (`web_identity_token_file`) are rejected anywhere in the chain, before the SDK is loaded.
  - `awsCredentials.source: "sso-role-chain"` with `profile` resolves an assume-role profile whose `source_profile` chain (up to 5 hops, no cycles) starts at an IAM Identity Center (SSO) profile: the SSO profile is resolved from the configured files, then STS AssumeRole is called per hop with explicit region, endpoint and credentials (never `AWS_REGION`, `AWS_PROFILE` or `AWS_ENDPOINT_URL*`). `credential_source`, `mfa_serial`, web identity and `credential_process` are rejected in the chain. `source: "profile"` keeps rejecting SSO-sourced role chains and points to this source.
  - Resolved credentials are reused for every file of a publish instead of being resolved again per upload.

  BREAKING CHANGE: S3 publishing fails with an InvalidConfigurationError unless `awsCredentials.source` is set (add `{ "source": "env" }` to keep using `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`). `AWS_PROFILE`, `AWS_SDK_LOAD_CONFIG`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` and an implicit `~/.aws/credentials` are no longer read. Missing credentials now fail with a clear error instead of an unsigned or env-fallback signature. For dotted bucket names without `region`, the region is looked up only when publishing. `awsCredentials` is never written to `app-update.yml`.
- Feat(signing)!: fail the build when the signing key isn't in `updateManifest.publicKey` _[`#10350`](https://github.com/electron-userland/electron-builder/pull/10350) [`6e3153b`](https://github.com/electron-userland/electron-builder/commit/6e3153bc6453dfa9ee01899fcd7de58f94d3763c)_

  BREAKING CHANGE: when `updateManifest.publicKey` is set explicitly and none of the keys the build signs update
  manifests with is in it, a publishing build now fails at build start, before anything is packed or uploaded, with an
  `InvalidConfigurationError` naming the key ids of the signing keys and of the listed keys (never key material). Such
  a release embeds no key it is signed with, so its installs would reject manifests signed with the current key(s).
  This was a warning before; a build without a publish policy still only warns. For a deliberate cutover release that
  is signed with the old key but embeds only the new one, set the new `updateManifest.allowSigningKeyOutsideTrustList:
  true` (explicit config only) to keep the warning. Nothing changes when `publicKey` is not set, since the trust list is
  then derived from the signing keys. See the v27 breaking changes guide.
- Feat(signing)!: `ELECTRON_BUILDER_UPDATE_SIGN_KEY` takes the PEM file base64-encoded on one line, so CI systems such as GitLab can mask it (#10344) — encode it with `base64 < update-private-key.pem | tr -d '\n'`, and for key rotation concatenate the PEM files and encode them once (`cat old.pem new.pem | base64 | tr -d '\n'`). BREAKING for the 27.0.0 alphas: a raw PEM, or any value that is not the standard base64 of complete PEM private keys (quoted, URL-safe, truncated, separately encoded keys joined together), now fails with an `InvalidConfigurationError` that never prints the value, and invalid or duplicate signing keys from any source are reported as an `InvalidConfigurationError` too; `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` and `updateManifest.signingKey` / `signingKeyFile` still take PEM, and `electron-builder create-update-key` prints the encode command for the key file it writes. _[`#10347`](https://github.com/electron-userland/electron-builder/pull/10347) [`f8a6719`](https://github.com/electron-userland/electron-builder/commit/f8a6719bded7b02881f7b88778f1645a53321825)_

### Minor Changes

- Feat(mac): `APPLE_API_KEY` also accepts the App Store Connect API key's `.p8` contents base64-encoded on one line, so masked CI variables can hold it (#10344) — electron-builder writes it to a new `0600` temporary file for each notarization and deletes it once notarytool is done; a path keeps working unchanged, and key text (PEM) or a damaged base64 value now fails before notarization with an `InvalidConfigurationError` that does not print the key. The notarization guide documented base64 content before it was supported. _[`#10347`](https://github.com/electron-userland/electron-builder/pull/10347) [`f8a6719`](https://github.com/electron-userland/electron-builder/commit/f8a6719bded7b02881f7b88778f1645a53321825)_
- Fix(forge): make the electron-forge-maker-\* packages loadable by Electron Forge 6+ (`MakerBase`-compatible default export class, also exported by name, with the maker `config` applied as the target's options); calling the default export as an Electron Forge 5 maker function still works _[`#10351`](https://github.com/electron-userland/electron-builder/pull/10351) [`1e32919`](https://github.com/electron-userland/electron-builder/commit/1e32919ec0bd9e5948376836ce26acb1fdc43655)_
- Feat(mac): embed the Electron 41+ ASAR integrity digest into the Electron Framework (signed again ad hoc afterwards), so with the `enableEmbeddedAsarIntegrityValidation` fuse the `ElectronAsarIntegrity` hashes in `Info.plist` can't be changed to match a modified `app.asar`; on by default, `mac.asarIntegrityDigest: false` opts out (#9648) _[`#10346`](https://github.com/electron-userland/electron-builder/pull/10346) [`4cd8a92`](https://github.com/electron-userland/electron-builder/commit/4cd8a921efb5e05f1b54489a02a7c2e5df54677e)_
- Feat(mac): add a `pkgDistributionCreated` hook (#10355), mirroring `appxManifestCreated` and `msiProjectCreated`. It is called with the path to the PKG target's `distribution.xml` after electron-builder has written it and before `productbuild` builds the installer from it, so the distribution (for example, its `<title>`) can be edited in place or replaced. _[`#10402`](https://github.com/electron-userland/electron-builder/pull/10402) [`09dae73`](https://github.com/electron-userland/electron-builder/commit/09dae73bf312ddcca5234ab302c11a0f95f01478)_

### Patch Changes

- Fix(signing): a base64 `CSC_LINK` / `WIN_CSC_LINK` / `CSC_INSTALLER_LINK` / `SNAP_CSC_LINK` / `cscLink` value must be valid standard base64 (line breaks are ignored; encode it with `base64 -w0` or `openssl base64 -A`) — a value with surrounding quotes, URL-safe characters or other stray characters fails with an `InvalidConfigurationError` that does not print the value; adds the strict `decodeStrictBase64` helper to builder-util. _[`#10347`](https://github.com/electron-userland/electron-builder/pull/10347) [`f8a6719`](https://github.com/electron-userland/electron-builder/commit/f8a6719bded7b02881f7b88778f1645a53321825)_
- Fix(win): rename Electron's `electron_wer.dll` Windows Error Reporting helper together with the executable for Electron 45 and later, so fail-fast crashes are captured in packaged apps _[`#10398`](https://github.com/electron-userland/electron-builder/pull/10398) [`e9c5ae6`](https://github.com/electron-userland/electron-builder/commit/e9c5ae6ac326216c21c8690e1f2f970711b7a405)_
- Fix(mac): keep an explicit `NSAllowsArbitraryLoads` from `mac.extendInfo`. Before, electron-builder always set `NSAppTransportSecurity.NSAllowsArbitraryLoads` to `true` on non-MAS builds, after `extendInfo` was merged, so an app could not turn it off. After, it is set to `true` only when the app has not set it; the local-networking and `localhost`/`127.0.0.1` exceptions that electron-updater's proxy needs are still added. _[`#10353`](https://github.com/electron-userland/electron-builder/pull/10353) [`f1e4a45`](https://github.com/electron-userland/electron-builder/commit/f1e4a4519e1172da023a8de031aa4a6bb319aa03)_
- Fix(nsis): pressing Tab while a one-click installer shows its progress banner no longer makes the installer stop responding; keyboard focus now moves from the hidden install page to the banner's status text, which screen readers also announce _[`#10396`](https://github.com/electron-userland/electron-builder/pull/10396) [`cf3f5db`](https://github.com/electron-userland/electron-builder/commit/cf3f5db080fe28989c96f9ccab402f48d5e5ef75)_
- Fix(nsis): pin the LZMA2 block size of differential-aware packages so their bytes no longer depend on the build host's thread count. On hosts with fewer than 4 threads (such as 2-CPU GitHub runners), 7-Zip wrote one solid stream, so most of the package changed every release and differential updates downloaded nearly the whole package. Output on 4+ thread hosts is unchanged. _[`#10335`](https://github.com/electron-userland/electron-builder/pull/10335) [`f0833ea`](https://github.com/electron-userland/electron-builder/commit/f0833ea0f4db96b7cfee7a1caba5cde24addbbde)_
- Fix(win): with `win.sign: false` or `null`, no certificate is read from `CSC_LINK` / `WIN_CSC_LINK`, and app-update.yml carries no derived `publisherName` _[`#10376`](https://github.com/electron-userland/electron-builder/pull/10376) [`38fba92`](https://github.com/electron-userland/electron-builder/commit/38fba920cb951122150ab8d41c58b6994bdd6f49)_
- Fix(win): fail the build when the signed NSIS installer (or nsis-web stub) is not signed by a certificate matching the publisherName that electron-updater verifies updates against _[`#10378`](https://github.com/electron-userland/electron-builder/pull/10378) [`60e3708`](https://github.com/electron-userland/electron-builder/commit/60e3708955724138009f157cf0ad3f80a36ddeae)_
- Fix(win): update the default `winCodeSign` toolset to `1.3.1`. The bundled macOS `osslsigncode` now ships its own OpenSSL, so signing Windows artifacts on macOS no longer needs Homebrew's `openssl@3` (and no longer fails with `Symbol not found: _OPENSSL_sk_set_thunks` when Homebrew's version doesn't match), and PKCS#11 signing works without installing libp11 or setting `OPENSSL_MODULES` _[`#10414`](https://github.com/electron-userland/electron-builder/pull/10414) [`5d84f91`](https://github.com/electron-userland/electron-builder/commit/5d84f91231a9853752e14b35f71dd8374dc97de9)_
- Fix(win): sign `.msi` with SHA-256 by default. An MSI holds a single signature, and electron-builder picked SHA-1 for it unless `signingHashAlgorithms` explicitly left SHA-1 out, so the default configuration (`["sha1", "sha256"]`) produced SHA-1-only signed MSIs. Now an MSI is signed with SHA-256 unless SHA-1 is the only algorithm listed. To keep the previous behaviour, set `signingHashAlgorithms: ["sha1"]`. Executables are still dual-signed by default. Because an MSI now takes the SHA-256 path, signtool timestamps it via RFC 3161 (`/tr rfc3161TimeStampServer /td sha256`) instead of the legacy `/t timeStampServer`, and a custom `win.sign` hook now receives `hash: "sha256"` for `.msi` files. Signing with an empty `signingHashAlgorithms` list now fails with an `InvalidConfigurationError` instead of running no signing pass and reporting the file as signed. _[`#10374`](https://github.com/electron-userland/electron-builder/pull/10374) [`0bef576`](https://github.com/electron-userland/electron-builder/commit/0bef5767fad365941747c88d01e31931e35960d9)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`45d3bc4`](https://github.com/electron-userland/electron-builder/commit/45d3bc431b5274b38b6b50b0b299d9ae6575469b) [`f8a6719`](https://github.com/electron-userland/electron-builder/commit/f8a6719bded7b02881f7b88778f1645a53321825) [`08d4a10`](https://github.com/electron-userland/electron-builder/commit/08d4a10765028f9a36c88aefcae4cbdc421dd358) [`538aef4`](https://github.com/electron-userland/electron-builder/commit/538aef405d68940cb1322147ab050c24eb581342) [`e021179`](https://github.com/electron-userland/electron-builder/commit/e0211790a42c88a968e65352256b78bddb8054c7) [`8b71ed8`](https://github.com/electron-userland/electron-builder/commit/8b71ed87224beed7c0674fdd312d54047095d965) [`0b508ab`](https://github.com/electron-userland/electron-builder/commit/0b508abc19243c7309931c693f7b91bc66d62fb9) [`370d18c`](https://github.com/electron-userland/electron-builder/commit/370d18cb25e18b204d9ddbaf010879f8939cbeef) [`b1460cc`](https://github.com/electron-userland/electron-builder/commit/b1460cc01adb394db3cffd1ba4b547b4181c562d) [`3910c94`](https://github.com/electron-userland/electron-builder/commit/3910c945cf9a4610072d2a9a4a01ad0131dd67de) [`46be1f4`](https://github.com/electron-userland/electron-builder/commit/46be1f48e51a59b846ca76e631fc9e4e33348fb5) [`9e0137e`](https://github.com/electron-userland/electron-builder/commit/9e0137e41597720f2ba4b473b066e56e41bcf5de) [`60e3708`](https://github.com/electron-userland/electron-builder/commit/60e3708955724138009f157cf0ad3f80a36ddeae) [`f8a6719`](https://github.com/electron-userland/electron-builder/commit/f8a6719bded7b02881f7b88778f1645a53321825)

</small>

- `builder-util-runtime@10.0.0-alpha.11`
- `builder-util@27.0.0-alpha.12`
- `electron-publish@27.0.0-alpha.12`
- `dmg-builder@27.0.0-alpha.12`
- `electron-builder-squirrel-windows@27.0.0-alpha.12`

</details>

## 27.0.0-alpha.11
### Major Changes

- Feat(flatpak): build bundles with `flatpak` and `flatpak-builder` directly, without `@malept/flatpak-bundler`, and build in unprivileged containers _[`#10316`](https://github.com/electron-userland/electron-builder/pull/10316) [`3f1d50b`](https://github.com/electron-userland/electron-builder/commit/3f1d50b49d96a48d38ad9008009782d4bcabd91a)_

  The flatpak target now runs `flatpak` and `flatpak-builder` itself, and the `@malept/flatpak-bundler` dependency is removed. A failed command prints the tool's output in the build error, and five known failures (`Failure spawning rofiles-fuse`, a `bwrap:` failure in `flatpak build-export`, `No remote refs found`, `Command 'electron-wrapper' not found` when rofiles-fuse cannot mount the app directory, and `execvp appstream-compose` when a `flatpak-builder` older than 1.4 composes AppStream metadata with the freedesktop SDK 24.08 or newer) log how to fix them first. A build with `flatpak.modules` warns once when `flatpak-builder` is older than 1.4.4, which the 24.08 and newer SDKs recommend for meson and cmake modules. The scratch directory is removed when the build ends.

  New options:

  - `flatpak.additionalArgs` passes extra arguments to the tools, by tool: `flatpakBuilder`, `buildExport` and `buildBundle`. With `{ flatpakBuilder: ["--disable-rofiles-fuse"], buildExport: ["--disable-sandbox"] }` the target builds in CI containers that have neither FUSE nor user namespaces (#10306).
  - `flatpak.installOrUpdateRefs`, `"all"` (the default) or a list of `"runtime"`, `"sdk"` and `"base"`: the refs that are left out are used as installed, without a `flatpak install` or `flatpak update`, and a missing one fails the build before anything is downloaded. `[]` builds with the refs of an image or an offline machine, and where the build user cannot update the base app (based on the options proposed in #10313).

  BREAKING CHANGE: `flatpak` >= 1.12.4 and `flatpak-builder` >= 1.2.2 are required, and checked before a runtime is installed. The stock packages of Ubuntu 22.04, Debian 12, RHEL 8 and 9 and newer releases meet this; v26 accepted older tools. `DEBUG=@malept/flatpak-bundler` no longer has any effect, and a flatpak build warns once when `DEBUG` still names it: use `DEBUG=electron-builder` to log every command.

  BREAKING CHANGE: `flatpak.runtimeVersion` and `flatpak.baseVersion` default to `26.08` instead of `20.08`, which Flathub reports as end-of-life. A build that sets neither is built for the `26.08` runtime, and the build machine installs the `26.08` runtime, SDK and base app if they are missing (about 3.2 GB). A build that leaves either option unset warns once, naming electron-builder v27 and the migration guide. Set both to `"20.08"` to keep the previous ones.

  BREAKING CHANGE: the default `flatpak.finishArgs` grant `--filesystem=xdg-download` instead of `--filesystem=home`: with read/write access to the home directory, code running in the app could write `~/.config/autostart` or `~/.bashrc` and so run outside the sandbox at the next login. App data under `~/.var/app` and files picked in a dialog are not affected; paths the app opens on its own outside Downloads are. They also leave out `--talk-name=org.freedesktop.Notifications` unless the base is `org.electronjs.Electron2.BaseApp` older than `23.08`, whose libnotify predates the notification portal; on desktops without a portal backend for notifications, notifications no longer appear. Builds that set `flatpak.finishArgs` are not affected, and a build that uses the defaults warns once, naming electron-builder v27 and the migration guide. To keep the v26 permissions, set `finishArgs` to the v26 list from the migration guide.

  BREAKING CHANGE: a `flatpak.files` destination or a `flatpak.symlinks` link that leaves the app prefix with `..` fails the build with an `InvalidConfigurationError`, before anything is installed. It was written outside the app in the build directory, for example over the app's `metadata`. The pairs of `flatpak.files` are copied one after another, and a directory can no longer be copied onto a symlink to a directory: v26 copied through the link, and the build now fails with `Cannot overwrite non-directory with directory` (`ERR_FS_CP_DIR_TO_NON_DIR`). Symlinks inside a copied directory are kept as they are. The errors of the tool-version check and of the app-prefix check say that they are new in electron-builder v27 and link the migration guide.
- Fix: confine linked files to the workspace and package-manager store by real path; opt in to external links with `fileOptions.allowExternalLinks`. A file of the app (packed into `app.asar` or copied with `asar: false`) that is a symlink, or is reached through one, is packaged only when its real path is inside the workspace root, the project or app directory, or the package-manager store (pnpm `storeDir`/`virtualStoreDir` from `node_modules/.modules.yaml`). Any other one, such as an `npm link` or a `file:` dependency outside the workspace, fails with `InvalidConfigurationError` (code `ERR_ELECTRON_BUILDER_FILE_OUTSIDE_WORKSPACE`), which names the file, its real path and the `fileOptions.allowExternalLinks` entry that allows it (`true`, or a list of directories, relative to the project directory or absolute, that linked files may resolve into; at the top level or per platform; default `false`, with a one-time warning when it allows a link). See https://www.electron.build/docs/contents#linked-files-must-resolve-inside-the-workspace _[`#10321`](https://github.com/electron-userland/electron-builder/pull/10321) [`08e8044`](https://github.com/electron-userland/electron-builder/commit/08e80443d3470f2d6bf5a0075e54f4e906079c9b)_
- Feat!: nest `files`, `extraResources` and `extraFiles` under `fileOptions` _[`#10319`](https://github.com/electron-userland/electron-builder/pull/10319) [`8f55928`](https://github.com/electron-userland/electron-builder/commit/8f5592839b6b2752754c19b8b7190ec86f55ef94)_

  The three file-copy lists live in a `fileOptions?: FilesBuildOptions | null` property at the configuration root and in every platform section (`mac`, `mas`, `masDev`, `win`, `linux`), the same way `directories` groups the build directories: `fileOptions.files`, `mac.fileOptions.extraResources`, and so on. `PlatformSpecificBuildOptions` does not extend `FilesBuildOptions`, and the TypeScript types and the JSON schema only have `fileOptions`.

  Flat `files` / `extraResources` / `extraFiles` keys in a config file, an `extends` parent, a `-c.files=…` override or the `config` object passed to `build()` are applied as their `fileOptions` counterparts before the configuration is validated, logging one warning per process that names the keys found and where they belong. When a flat key and its `fileOptions` counterpart are set on the same object, `fileOptions` wins and the build warns about the conflict. A CLI override or a parent config's flat key is merged with `fileOptions`. A `fileOptions` that is not an object (for example a list of globs written directly under it) fails the build with a message showing the nested form.

  Code that reads `files`, `extraResources` or `extraFiles` from the loaded configuration (for example a hook reading `context.packager.config.files`, or `buildResult.configuration.extraResources`) gets the `fileOptions` value, with a warning per key: the loaded configuration and its platform sections forward these reads through non-enumerable properties, which stay out of the effective config, `JSON.stringify` and `Object.keys`. Assigning them throws a configuration error naming the `fileOptions` property to set instead.

  `deepAssign` (builder-util-runtime) copies only enumerable own properties, so the forwarding properties are never copied into merged options.

  `electron-builder migrate-schema` (static and JS/TS configs) moves flat keys under `fileOptions` at the root and per platform. A flat key also set under `fileOptions` is removed with a warning, since the build ignores it.

  See https://www.electron.build/docs/migration/v27-breaking-changes#file-options-fileoptions
- Fix: confine copies to the app output directory by real path, so that a symlink among copied files (app directory, `extraResources`/`extraFiles`/`extraDistFiles` sources, `node_modules`) cannot make electron-builder write or package files elsewhere on the build machine; opt in to external links with `fileOptions.allowExternalLinks`. `copyDir` (extraResources/extraFiles) and the `asar: false` app copy refuse a destination whose directory resolves outside the app output directory, replace (never follow) a symlink at a destination file, and recreate a symlink only when it stays inside the output (or, for extraResources/extraFiles, leads into the workspace or the package-manager store, with a one-time warning). The fixed-name files written after the copies (`app-update.yml`, `package-type`, `apparmor-profile`, NSIS `elevate.exe`, the snap `command.sh`, `Squirrel.exe` and the Squirrel execution stub) replace a symlink at their name instead of writing through it. Windows `zip`/`7z` archives, the NSIS app package, AppX/MSIX and Squirrel.Windows packages, which store what a symlink points to, refuse a symlink that leaves the app. An intended symlink of this kind is allowed by the `fileOptions.allowExternalLinks` build option (`true`, or a list of directories its real target may be in; at the top level or per platform, a platform's value replacing the top-level one), with a one-time warning; a write through a symlink is always refused. Errors are `InvalidConfigurationError` with code `ERR_ELECTRON_BUILDER_PATH_OUTSIDE_ROOT`, suggest the `fileOptions.allowExternalLinks` entry and link to https://www.electron.build/docs/contents#symlinks-that-leave-the-app-are-refused. New builder-util helpers: `assertWritableWithin`, `prepareFixedNameWrite`, `WriteContainment`, `resolvePhysicalPath`, `findEscapingSymlinks`, `assertNoSymlinkLeaves`, `ExternalLinkPolicy`. _[`#10321`](https://github.com/electron-userland/electron-builder/pull/10321) [`08e8044`](https://github.com/electron-userland/electron-builder/commit/08e80443d3470f2d6bf5a0075e54f4e906079c9b)_

### Minor Changes

- Feat(asar): `asar.contentAlignment` — align the start of every packed file's content inside `app.asar` to a multiple of N bytes (zero padding between files; order, sizes and per-file integrity unchanged). Meant for differential updates with `nsis.differentialPackage: "store-asar"`: the asar header stores absolute content offsets, so without alignment a change that grows a file by one byte shifts every later offset and most of the header is re-downloaded; with `512` a small length-changing edit measured 414 KB → 139 KB of differential download for 2.2 % more asar size. Off by default. _[`#10311`](https://github.com/electron-userland/electron-builder/pull/10311) [`a4ff5db`](https://github.com/electron-userland/electron-builder/commit/a4ff5db6261c8370d6041fd597437443ca5d3bb8)_
- Fix(asar): `asar.ordering` is now honored — the documented option was typed but never applied to the archive electron-builder packs (it packs through `@electron/asar`'s stream API, which takes no ordering option). Listed files are packed first, in the order of the file (same line syntax as `@electron/asar`: optional leading `/` or `<count>:` prefix, blank lines ignored), directories keep their positions, everything else follows in its original order; coverage is logged. _[`#10310`](https://github.com/electron-userland/electron-builder/pull/10310) [`8eff005`](https://github.com/electron-userland/electron-builder/commit/8eff005219db1d17363add3ef4902e5b14798241)_
- Feat(flatpak): warn about `--no-sandbox` and the flatpak id, and fix the wrapper, `useWaylandFlags`, MIME types and failed builds _[`#10316`](https://github.com/electron-userland/electron-builder/pull/10316) [`3f1d50b`](https://github.com/electron-userland/electron-builder/commit/3f1d50b49d96a48d38ad9008009782d4bcabd91a)_

  - Warns once per build when `--no-sandbox` reaches the flatpak's `electron-wrapper`, naming `linux.executableArgs` and/or `flatpak.executableArgs` as its source: inside flatpak, Chromium's sandbox works through zypak, and the flag gives renderer processes every permission of the app. The flag is kept. `linux.executableArgs` are merged into the flatpak options, and an empty `flatpak.executableArgs` adds nothing: `--no-sandbox` for the AppImage alone belongs in `appImage.executableArgs`, and `flatpak.executableArgs: null` leaves all of `linux.executableArgs` out of the flatpak.
  - Warns once per build when the flatpak id is derived from the package name (neither `linux.appId` nor `appId` is set: the id names the app's `~/.var/app/<id>` data directory, and another vendor's bundle with the same `com.electron.<name>` id installs over the app), and when `desktopName` is set but is not `<flatpak id>.desktop` (the bundle's desktop entry is named after the id, and Electron names the app's windows after `desktopName`, so desktops cannot match the two).
  - The `electron-wrapper` script replaces itself with the app (`exec`) instead of staying as its parent shell, and tests the session with the POSIX `=`: the `==` failed with "unexpected operator" where `/bin/sh` is dash, and dropped the Wayland flags.
  - `flatpak.useWaylandFlags` picks its flags by Electron version: none from Electron 38, which chooses Wayland by itself in a Wayland session (the build logs that the option has no effect), `--ozone-platform=wayland` from Electron 16, and `--enable-features=UseOzonePlatform --ozone-platform=wayland` before that or for an unknown version. From Electron 16 the wrapper no longer adds a second `--enable-features`, which could replace one in `executableArgs`; a build with Electron 16 to 37 warns once about the change, naming electron-builder v27 and the migration guide.
  - An invalid flatpak id (fewer than three elements, an empty element or one starting with a digit, more than 255 characters), such as `com.myapp` or `com.electron.3d_viewer` from a package named `3d-viewer`, fails the build before the runtime, SDK and base app are installed, with an `InvalidConfigurationError` naming the rule. It failed in `flatpak-builder`, after those were installed (about 3.2 GB for the default version).
  - The `__flatpak-<arch>` stage directory is removed from the output directory when preparing it fails, for example on an invalid desktop entry or a missing license file.
  - The MIME types of `fileAssociations` (every `mimeType` that is set) are declared in the bundle's `share/mime/packages/<id>.xml`, which flatpak exports, as the AppImage and deb/rpm targets do: the desktop entry listed the types, but nothing defined a custom one. Set `mimeType` only for a type of your own: each is declared with the description `<productName> document`, which for a standard type such as `text/markdown` can change how the desktop describes every such file. List standard types in `linux.mimeTypes`, which only adds them to the desktop entry.
- Feat(snap): `"default"` in `snapcraft.core24.plugs` now merges the remaining entries into the full default plug set (including `browser-support` and, without the `gnome` extension, the content-snap plugs), deduplicated by name, with descriptor objects overriding a default plug's attributes _[`#10294`](https://github.com/electron-userland/electron-builder/pull/10294) [`efec238`](https://github.com/electron-userland/electron-builder/commit/efec2385c8c768587e565cab20013fc8dca0c33a)_
- Feat(app-builder-lib): warn at build start when a `process.env` variable removed in v26 → v27 is still set _[`#10293`](https://github.com/electron-userland/electron-builder/pull/10293) [`d2c979b`](https://github.com/electron-userland/electron-builder/commit/d2c979b19f222f4c296c96acd0d2f3917acbf536)_

  - Added `warnOnRemovedEnvVars()` (registry in `app-builder-lib/src/util/removedEnvVars.ts`), invoked once per build from the `Packager` constructor so both the CLI and programmatic `build()` API surface the same guidance. When a removed variable is still present in the environment it is otherwise silently ignored — this logs a one-time deprecation warning naming the variable and its replacement.
  - Covers the removed toolset-path overrides (`APPIMAGE_TOOLS_PATH`, `MKSQUASHFS_PATH`, `LINUX_TOOLS_MAC_PATH`, `CUSTOM_FPM_PATH`, `ELECTRON_BUILDER_NSIS_DIR`, `ELECTRON_BUILDER_NSIS_RESOURCES_DIR`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_WINE_TOOLSET_DIR`, `ELECTRON_BUILDER_7ZIP_PATH`, `ELECTRON_BUILDER_ICONS_TOOLSET_DIR`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH`, `ELECTRON_BUILDER_WINDOWS_KITS_PATH`, `SIGNTOOL_PATH`) → `toolsets.*` / `win.sign`; the `USE_SYSTEM_*` toggles; `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` → `ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP`; `CI_BUILD_TAG` → `CI_COMMIT_TAG`; and `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` → `ignoredProductionDependencies`.
  - Internal/test-only variables (`JEST_WORKER_ID`, `TEST_SET_BABEL_PRESET`) and `npm_lifecycle_event` (set by npm for every script) are intentionally excluded from the runtime scan.
  - Migration docs: filled the previously undocumented removed vars in the v27 breaking-changes catalogue (the toolset-path family plus `MKSQUASHFS_PATH`), added a "Replace with" column, and documented the `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` rename and the removed `npm run release` implicit-publish behavior.

### Patch Changes

- Fix(appimage): resolve a `toolsets.appimage` version pin to exactly that release instead of letting any pin other than `"1.0.3"` float to the newest bundle, and reject unknown versions with an `InvalidConfigurationError` rather than downloading without a checksum _[`#10291`](https://github.com/electron-userland/electron-builder/pull/10291) [`86298ab`](https://github.com/electron-userland/electron-builder/commit/86298abd9857f56e7124d59e4c5373333d05ceda)_
- Fix(asar): a missing `asar.ordering` file now fails with a configuration error naming the paths tried and the v27 migration notes, builds that apply an ordering file warn once that the option is now honored, ordering lines with `\` separators match on macOS and Linux, and lines naming a directory no longer count as missing in the coverage log _[`#10320`](https://github.com/electron-userland/electron-builder/pull/10320) [`866bb00`](https://github.com/electron-userland/electron-builder/commit/866bb0082c6561be357c6d9df4de6bd66e524607)_
- Chore(deps): update @electron/___ dependencies to `latest` _[`#10244`](https://github.com/electron-userland/electron-builder/pull/10244) [`a49daae`](https://github.com/electron-userland/electron-builder/commit/a49daae0ad0a2ca8a53e07aa031c5d00fde8bbb5)_
- Fix: bump @electron/rebuild to 4.2.1 so cross-platform builds from one node_modules no longer reuse a native module built for another platform (#10031) _[`#10308`](https://github.com/electron-userland/electron-builder/pull/10308) [`067913d`](https://github.com/electron-userland/electron-builder/commit/067913dcd586dc9c016206f28326e186de8d9d85)_
- Fix(docs): repair broken links and anchors across the docs site and JSDoc, and export the `SnapOptions24`, `SnapOptionsLegacy`, `SnapOptionsCustom` and `RemoteBuildOptions` types from `app-builder-lib` so their API reference pages are generated _[`#10305`](https://github.com/electron-userland/electron-builder/pull/10305) [`2fdbcae`](https://github.com/electron-userland/electron-builder/commit/2fdbcae5b136c486d3afa3e564d032b5a79dae05)_
- Docs(blockmap): state the regions size/sha512 guarantee for file-output mode only _[`#10325`](https://github.com/electron-userland/electron-builder/pull/10325) [`d2af5d1`](https://github.com/electron-userland/electron-builder/commit/d2af5d1b07bc9d1e00e4b65a3d6a9da471ea6ea9)_
- Fix: accept forward slashes in isOutsidePath on Windows _[`#10307`](https://github.com/electron-userland/electron-builder/pull/10307) [`0dffd5b`](https://github.com/electron-userland/electron-builder/commit/0dffd5b787df50d8796817b42d1f542f831f0d6b)_
- Fix: contain mapped app file destinations _[`#10137`](https://github.com/electron-userland/electron-builder/pull/10137) [`bb6b24c`](https://github.com/electron-userland/electron-builder/commit/bb6b24c25e96e00a87ec183b5369b553880bea18)_
- Fix(linux): validate `.desktop` entry keys and values before writing them, for every Linux target _[`#10316`](https://github.com/electron-userland/electron-builder/pull/10316) [`3f1d50b`](https://github.com/electron-userland/electron-builder/commit/3f1d50b49d96a48d38ad9008009782d4bcabd91a)_

  The desktop entry of every Linux target that writes one is checked before it is written, so a configuration can no longer produce a corrupt `.desktop` file. The build fails with an `InvalidConfigurationError` naming the group and the key for a value with `\r` or `\n` inside it (from `linux.desktop.entry`, `desktopActions`, `linux.category`, `linux.mimeTypes`, `fileAssociations` or `protocols`), whose second line would become a new key or group of the file; a key that GLib, which most desktops read the file with, rejects (empty, or with `=`, a line break, or brackets other than a trailing locale such as `Name[de]`), which makes it ignore the whole file; and a `desktopActions` name with `[`, `]` or a control character. Write such a value on one line, with a newline in a string value as `\n`. Line breaks at the end of a value, as in a YAML block scalar, are dropped, and values are otherwise still written as given, so escapes such as `\;` keep working. Keys that the specification does not allow but desktop environments read, such as `X_Foo`, are kept.
- Refactor: once-only build and updater warnings use `log.once` / `log.limit` (and the updater's per-instance counter) instead of hand-rolled flags and sets; a concurrently resolved NSIS ProgID notice can no longer print twice _[`#10303`](https://github.com/electron-userland/electron-builder/pull/10303) [`6fe881e`](https://github.com/electron-userland/electron-builder/commit/6fe881ea4db4a92c8fbac7d435607d0ccebe2775)_
- Feat(builder-util): `log.limit({ key, max, scope })` / `log.once(key, scope)` emit a keyed message at most N times (per process, or per scope object), replacing hand-rolled "already warned" flags; electron-updater counts once-per-updater warnings internally without changing the injectable `Logger` interface. Both share one limiter (`wrap()` on any `{ info, warn, error, debug? }` logger, including `console`), and its `LogLevel`, `LogLimitOptions`, `LoggerLike` and `LimitedLogger` types are now exported from builder-util-runtime (builder-util re-exports them) _[`#10302`](https://github.com/electron-userland/electron-builder/pull/10302) [`5cbbc8d`](https://github.com/electron-userland/electron-builder/commit/5cbbc8de8e0fb585cfa97e80644e8a29ab7d8ff4)_
- Fix(nsis): point the removed `customNsisBinary` / `customNsisResources` build error and `migrate-schema` warning at the custom NSIS migration guide and the `toolsets.nsis` bundle docs, and fix their stale breaking-changes anchor _[`#10286`](https://github.com/electron-userland/electron-builder/pull/10286) [`7e42d2f`](https://github.com/electron-userland/electron-builder/commit/7e42d2f526fb4fc03c4ccfcc3e7d37290c44b632)_
- Fix(nsis): the installer copies itself into `%LOCALAPPDATA%\<app>-updater` only when the app has an `app-update.yml`. Before, every install kept that copy, which only electron-updater reads (as the base for a differential download), so apps without an update configuration carried a second copy of their installer, and the uninstaller left it behind. After, those apps get no copy; apps with an update configuration keep it as before. _[`#10261`](https://github.com/electron-userland/electron-builder/pull/10261) [`0df65dc`](https://github.com/electron-userland/electron-builder/commit/0df65dc90671b6d97ed89303ca6874a2938b8c35)_
- Fix(nsis): log once when the installer skips keeping its copy for electron-updater's differential download cache because `resources/app-update.yml` was not found _[`#10298`](https://github.com/electron-userland/electron-builder/pull/10298) [`38fe001`](https://github.com/electron-userland/electron-builder/commit/38fe001fabb97129dafa3e96ac08c0376b35465f)_
- Fix: retry an Electron/toolset download that times out instead of failing the build. Before, a silent connection ended in undici's 300s headers/body timeout, which was not treated as retryable, and the 10 minute cap on a download was one `AbortSignal.timeout()` shared by all attempts, so no attempt could follow it. After, each attempt gets its own 10 minute cap, and an attempt that hits it or undici's timeouts is retried once, with a warning in the log. _[`#10269`](https://github.com/electron-userland/electron-builder/pull/10269) [`e7d9cad`](https://github.com/electron-userland/electron-builder/commit/e7d9cad9e4d49cbcffd2bcea204260728b23f3ea)_
- Fix: reject aborted S3 upload responses _[`#10145`](https://github.com/electron-userland/electron-builder/pull/10145) [`80c9c3f`](https://github.com/electron-userland/electron-builder/commit/80c9c3fdf4a332a00df2f2a4ad75428a24136c93)_
- Fix(snap): core24 no longer requests `browser-support` with `allow-sandbox` by default (the Snap Store rejects it for non-vetted publishers); default core24 snaps now launch with `--no-sandbox` and omit `chrome-sandbox`, and an explicitly configured `allow-sandbox` logs a store-review warning _[`#10294`](https://github.com/electron-userland/electron-builder/pull/10294) [`efec238`](https://github.com/electron-userland/electron-builder/commit/efec2385c8c768587e565cab20013fc8dca0c33a)_
- Fix(snap): stop deleting `chrome-sandbox` from the shared `linux-unpacked` dir when building a core18/core20/core22 template snap. The delete raced the other Linux targets, so a deb, rpm or AppImage built in the same run could ship without `chrome-sandbox` (no SUID sandbox fallback), and AppImage could fail with `ENOENT`. The snap still omits `chrome-sandbox`; the `mksquashfs` input list already filters it out. _[`#10327`](https://github.com/electron-userland/electron-builder/pull/10327) [`798adc4`](https://github.com/electron-userland/electron-builder/commit/798adc41f80469bd036cc1b0c566e0489fbc83d7)_
- Fix(snap): pack legacy-base (core18/core20/core22) template snaps with the `mksquashfs` from `toolsets.appimage` instead of the hardwired legacy `"0.0.0"` bundle, whose mksquashfs supports only gzip/xz, so `compression: "lzo"` (and `linux.compression: "store"`, which maps to lzo) builds again (#7013); a `toolsets.appimage: "0.0.0"` pin combined with `lzo` now fails early with an `InvalidConfigurationError` instead of inside `mksquashfs` _[`#10291`](https://github.com/electron-userland/electron-builder/pull/10291) [`86298ab`](https://github.com/electron-userland/electron-builder/commit/86298abd9857f56e7124d59e4c5373333d05ceda)_
- Fix: enforce workspace path boundaries for asar _[`#10135`](https://github.com/electron-userland/electron-builder/pull/10135) [`ed43b10`](https://github.com/electron-userland/electron-builder/commit/ed43b10045454c01b6ce87633cf8f0d517aa07df)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`68aa2ff`](https://github.com/electron-userland/electron-builder/commit/68aa2ff1d5bc713819cd98bfb34c890fbe03a93a) [`ea41d9a`](https://github.com/electron-userland/electron-builder/commit/ea41d9af10840fbb56d60ff701e1282a0e16a6fb) [`2fdbcae`](https://github.com/electron-userland/electron-builder/commit/2fdbcae5b136c486d3afa3e564d032b5a79dae05) [`8854be3`](https://github.com/electron-userland/electron-builder/commit/8854be3dda9bc3f51a71ad44b51961b946a8c99e) [`4b6e63f`](https://github.com/electron-userland/electron-builder/commit/4b6e63f3490a50806839fa44fb790612cf5da1a2) [`5cbbc8d`](https://github.com/electron-userland/electron-builder/commit/5cbbc8de8e0fb585cfa97e80644e8a29ab7d8ff4) [`8f55928`](https://github.com/electron-userland/electron-builder/commit/8f5592839b6b2752754c19b8b7190ec86f55ef94) [`09a2f30`](https://github.com/electron-userland/electron-builder/commit/09a2f305dc550bf817d5564631073c14c002ea6b) [`80c9c3f`](https://github.com/electron-userland/electron-builder/commit/80c9c3fdf4a332a00df2f2a4ad75428a24136c93) [`08e8044`](https://github.com/electron-userland/electron-builder/commit/08e80443d3470f2d6bf5a0075e54f4e906079c9b) [`434f6e9`](https://github.com/electron-userland/electron-builder/commit/434f6e98b017c14176be9aaf06891f09624c88fc)

</small>

- `builder-util-runtime@10.0.0-alpha.10`
- `builder-util@27.0.0-alpha.11`
- `electron-publish@27.0.0-alpha.11`
- `electron-builder-squirrel-windows@27.0.0-alpha.11`
- `dmg-builder@27.0.0-alpha.11`

</details>

## 27.0.0-alpha.10

### Major Changes

- Feat!: a code-signed Windows build that writes `app-update.yml` (an `nsis`, `nsis-web` or `electronUpdaterAware` `appx` target with a publish configuration, including one inferred from a GitHub `repository`) now fails with an `InvalidConfigurationError` when its publisher name cannot be determined: any custom `win.sign.sign` hook without `win.sign.publisherName` (its publisher name is never derived from a certificate, not even one in the config — `certificateFile`, `certificateSubjectName`, `certificateSha1`, `cscLink` — or from `WIN_CSC_LINK` / `CSC_LINK`, because the hook may sign with another one), or a certificate without a Common Name (including a certificate-store subject, which no longer yields an undefined publisher name). Set `win.sign.publisherName` to the subject of the signing certificate (copy it from a binary your hook already signed), or set `win.verifyUpdateCodeSignature: false` only if your updates are not Authenticode-signed or you don't use electron-updater. Error and warning messages now name `win.sign.publisherName` instead of the removed `win.publisherName`. _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_
- Feat!: electron-builder sets `isAdminRightsRequired` in the update info of every per-machine `nsis` and `nsis-web` build (`perMachine: true`), including assisted installers (`oneClick: false`) that don't set `packElevateHelper` and builds with `differentialPackage: false`, and writes it into the file entry of the installer for `nsis-web` builds too, so their updates are started with `elevate.exe` directly and, like other per-machine updates, are not installed automatically at launch with `autoInstallEvent: "onNextLaunch"` (call `installPendingUpdateIfAvailable()`) _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_
- Feat!: remove `customNsisBinary` / `customNsisResources` in favour of `toolsets.nsis` and `installerDebugLogging`; hint `--config` in `migrate-schema` _[`#10276`](https://github.com/electron-userland/electron-builder/pull/10276) [`a5eff4b`](https://github.com/electron-userland/electron-builder/commit/a5eff4b2179b949f72f791e7ff2406a30f077795) [@claude](https://github.com/apps/claude)_

  v27 had stopped using a custom NSIS bundle set via `nsis.customNsisBinary` (also on `nsisWeb` / `portable`) or `customNsisResources` and silently built with the default NSIS. Both keys and the exported `CustomNsisBinary` type are now removed, and a config that sets them fails the build with a message naming the replacement:

  - a custom NSIS build moves to `toolsets.nsis: { url, checksum, version }`. The url and the v26 base64 SHA-512 checksum work as before (see https://www.electron.build/docs/toolsets#custom-toolset-checksum), but the bundle must contain the NSIS plugins (`plugins/` or `windows/Plugins/`), which v26 read from a separate resources bundle
  - `customNsisBinary.debugLogging` becomes `nsis.installerDebugLogging` (also on `nsisWeb`). It needs a log-enabled NSIS (`makensis` and stubs compiled with `NSIS_CONFIG_LOG=yes`), which the bundled `toolsets.nsis` versions are not, so setting it without a custom `toolsets.nsis` now fails with a configuration error instead of a `LogSet` error from `makensis`

  `electron-builder migrate-schema` (static and JS/TS configs) moves `debugLogging` to `installerDebugLogging` (dropping it, with a warning, for `portable`, where it had no effect) and removes a `customNsisBinary` that sets nothing else. It leaves a custom bundle in place and warns, without printing its url or checksum, because the bundle itself has to change.

  Any custom toolset (`toolsets.<name>: { url, checksum }`) with a checksum that is neither a SHA-256 hex value nor a base64 SHA-512 (for example a `sha256:` prefixed value) now fails with a configuration error linking to https://www.electron.build/docs/toolsets#custom-toolset-checksum before anything is downloaded, instead of a generic checksum mismatch afterwards. An uppercase hex value is lowercased.

  When `migrate-schema` finds no config, its error now lists every auto-detected file name (including `electron-builder.mjs`) and says that a config file with another name needs `--config <path>`.

- Feat!: NSIS web-installer updates are rejected unless `disableWebInstaller` is `false` (the v27 grace period is removed; cached and install-on-next-launch web updates re-verify the web package), and the nsis-web installer verifies `--package-file` and versioned package downloads against its built-in SHA-512 hashes (opt out with `nsisWeb.allowUnverifiedAppPackage`). Set `disableWebInstaller` before the app is ready: a pending install-on-next-launch web update is checked against it at app `ready` _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_
- Feat!: the nsis-web installer verifies and installs its own copy of a local app package. A package passed via `--package-file` (electron-updater does this for updates) or found next to the installer is first copied into the installer's own temporary directory; the checksum is computed on that copy and that copy is what is extracted. With `nsisWeb.allowUnverifiedAppPackage` a package passed via `--package-file` is still copied, but not verified. The local package file is now left in place (the installer's copy is moved into the app's update cache instead), and the installation is aborted (exit code `2`) if a `--package-file` package cannot be copied; a package found next to the installer that cannot be copied is ignored and the package is downloaded, as when its checksum doesn't match. electron-updater removes the package it passed via `--package-file` from its `pending` cache directory at startup once the app runs the version of that update (`update-info.json` records the version of a web installer update for this); the package of an update that is not installed yet, or whose install failed, is kept. _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_

### Minor Changes

- Feat(blockmap): chunk the stored `resources/app.asar` region with finer content-defined blocks (4/8/16 KiB) than the rest of the artifact. With `nsis.differentialPackage: "store-asar"`, the asar sits uncompressed in the package and in the signed installer, so its byte range is now chunked on its own parameters instead of the 8/16/32 KiB default used everywhere else — a one-line app-code change costs 5–17% fewer bytes on the wire (measured on a ~32 MB asar). The blockmap format is unchanged and every shipped electron-updater reads it exactly as before; when the asar bytes cannot be located in the package the build logs a warning and falls back to default chunking rather than failing. _[`#10235`](https://github.com/electron-userland/electron-builder/pull/10235) [`e75e896`](https://github.com/electron-userland/electron-builder/commit/e75e896b93e28b1dd21a704a2f48439e09c05a10) [@imlucas](https://github.com/imlucas)_

  Note for apps already shipping `"store-asar"` (available since 26.x via #10201 and 27.0.0-alpha.9): the block boundaries inside the asar region change once. The first differential update from an installer built without this change to one built with it re-downloads close to the whole asar; updates between installers built with it get the smaller deltas.

- Feat(toolsets): accept a base64 SHA-512 checksum for custom toolsets and verify local `file://` archives _[`#10283`](https://github.com/electron-userland/electron-builder/pull/10283) [`02bf5b0`](https://github.com/electron-userland/electron-builder/commit/02bf5b09790e4ff36b7b639437ef765a7d185e73) [@claude](https://github.com/apps/claude)_

  `toolsets.<name>.checksum` now accepts the base64-encoded SHA-512 of the archive (88 characters, e.g. `openssl dgst -sha512 -binary <archive> | openssl base64 -A`) as well as the SHA-256 hex. v26 used base64 SHA-512 for all toolset checksums, so a v26 value carries over unchanged. v27 defaults to SHA-256 hex because toolset downloads moved to the official `@electron/get` package, whose checksum verification (`sumchecker`) only supports SHA-256 hex, so a SHA-512 download is verified by electron-builder before it is cached or extracted, and a corrupted download is deleted. A local `file://` archive is now verified against its checksum before it is extracted; on a mismatch the build fails with a configuration error naming the file and both checksums, and the file is left in place. Prefixed values (`sha256:…`, `sha512-…`) and a hex-encoded SHA-512 are still rejected before anything is downloaded. See https://www.electron.build/docs/toolsets#custom-toolset-checksum

- Fix: `nativeModules.buildDependenciesFromSource` no longer skips the native-dependency rebuild when the target platform differs from the host (which shipped the host's binary). Native modules cannot be cross-compiled from source, so such targets are now rebuilt with prebuilt binaries for the target and a warning is logged. feat: after packing (per slice for macOS universal, before the merge), every `.node` addon in `app.asar`, `app.asar.unpacked` or `app` is identified from its ELF / Mach-O / PE header and compared with the target platform/arch; a mismatch fails the build with the file, detected and expected target. Other mismatched native files (`.so`, `.dylib`, `.dll`, `.exe`) only warn, and files declared for another platform (`package.json` `os`/`cpu`, `prebuilds/<platform>-<arch>/` paths) are skipped. New opt-out option `nativeModules.verifyNativeBinaries?: boolean | "warn" | null` (`"warn"` logs only, `false` skips). _[`#10265`](https://github.com/electron-userland/electron-builder/pull/10265) [`0966275`](https://github.com/electron-userland/electron-builder/commit/0966275eda68f3f27e6e179ad2d2c7645790a2e2) [@claude](https://github.com/apps/claude)_
- Feat: add `writeEffectiveConfig` to control writing `builder-effective-config.yaml`. Before, the file was only written for local interactive builds, so CI steps could not read the resolved configuration (e.g. the detected `electronVersion`). Set `true` to always write it or `false` to never write it; the default is unchanged. _[`#10260`](https://github.com/electron-userland/electron-builder/pull/10260) [`5f2f906`](https://github.com/electron-userland/electron-builder/commit/5f2f9065a6bd28842cbef786f41753641ad747ee) [@bymarvin](https://github.com/bymarvin)_

### Patch Changes

- Chore(deps): update dependency undici to v7.29.1 [security] _[`#10259`](https://github.com/electron-userland/electron-builder/pull/10259) [`2b3417b`](https://github.com/electron-userland/electron-builder/commit/2b3417bd76bcfeb539a835205e1507eb554a7b86) [@renovate](https://github.com/apps/renovate)_
- Fix: point the `PUBLISH_FOR_PULL_REQUEST` and `CSC_FOR_PULL_REQUEST` warnings at the current CircleCI page on secrets in forked pull request builds. The previous link returned 404. _[`#10268`](https://github.com/electron-userland/electron-builder/pull/10268) [`79f0062`](https://github.com/electron-userland/electron-builder/commit/79f0062e2746fcb20cd116149795ac07ce8f1b65) [@bymarvin](https://github.com/bymarvin)_
- Fix: reject a collected node*modules tree unless every declared production dependency is present or reported as legitimately absent, so a partial tree falls back to traversal *[`#10281`](https://github.com/electron-userland/electron-builder/pull/10281) [`f63691e`](https://github.com/electron-userland/electron-builder/commit/f63691e78c396fb83606e520dada1687ab3ef2ae) [@claude](https://github.com/apps/claude)\_
- Perf: make module downward search linear _[`#10149`](https://github.com/electron-userland/electron-builder/pull/10149) [`bd7786f`](https://github.com/electron-userland/electron-builder/commit/bd7786f24b3b9eeb026931a2c0af9aad928afe7a) [@OskarEichler](https://github.com/OskarEichler)_
- Fix(mac): sign with the unique certificate hash, and keep MAS `ElectronTeamID` automation working _[`#10238`](https://github.com/electron-userland/electron-builder/pull/10238) [`56d2d74`](https://github.com/electron-userland/electron-builder/commit/56d2d746123efa1edd4caa6871fadfedec261438) [@Bug-Reaper](https://github.com/Bug-Reaper)_

  `codesign --sign` was given the certificate's common name, which fails with `ambiguous (matches "X" and "X" ...)` when the keychain holds more than one valid certificate with that name. It is now given the certificate's SHA-1 hash, which is unique.

  `@electron/osx-sign` parses the Team ID out of the identity _name_ to fill in `ElectronTeamID` for sandboxed (MAS) apps, so electron-builder now writes that key into the app's `Info.plist` itself before signing — the same value from the same source — instead of relying on the identity string carrying it. A custom signer replaces osx-sign entirely, so it keeps receiving the bare hash and its `Info.plist` is left untouched.

  Also fixes `savePlistFile` destroying `<data>` and `<date>` values, which it rewrote as a `<dict>` of byte integers and an empty `<dict>` respectively.

- Fix(migrate-schema): print an advisory, for JS/TS configs as well as JSON, YAML, TOML and package.json ones, for a `generic` publish `url` with a query string: electron-updater sends the feed query and the credential headers only to downloads on the feed's origin. The build prints the same warning once per feed (naming the query parameters, not their values) when it writes such a feed to `app-update.yml`, so it does not depend on `migrate-schema` having been run _[`#10270`](https://github.com/electron-userland/electron-builder/pull/10270) [`ec9135d`](https://github.com/electron-userland/electron-builder/commit/ec9135d0626879479ffa4235006f06b14375cc43) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis): warn when `differentialPackage: "store-asar"` finds no `resources/app.asar` (e.g. `asar: false`) instead of silently compressing the package normally _[`#10246`](https://github.com/electron-userland/electron-builder/pull/10246) [`1b0225e`](https://github.com/electron-userland/electron-builder/commit/1b0225e22436c578533ad280b64eab7c41947a48) [@claude](https://github.com/apps/claude)_
- Fix(nsis): apply the uninstaller icon patch when extracting the uninstaller without running the installer, verify the NSIS integrity check before shipping it, and use this extraction on every host (running the installer is now only a fallback) _[`#10262`](https://github.com/electron-userland/electron-builder/pull/10262) [`ba65cf6`](https://github.com/electron-userland/electron-builder/commit/ba65cf6db5648581677d77bfe4a06403f0a6f2cd) [@claude](https://github.com/apps/claude)_
- Fix(nsis): keep installer extraction in sync with the payload format when `useZip` is set (ignored with a warning for differential-aware builds and for `nsis-web`, which always use 7z), and only share an app package between targets (e.g. nsis + portable) whose packaging settings match _[`#10248`](https://github.com/electron-userland/electron-builder/pull/10248) [`6312a4d`](https://github.com/electron-userland/electron-builder/commit/6312a4d47d8fc20371ba3be8f6063ac1b581dd77) [@claude](https://github.com/apps/claude)_
- Fix(nsis): a silent nsis-web installer run exits with code 2 when the app package cannot be downloaded, instead of waiting on the retry prompt. A cancelled package download, an app package that cannot be extracted, and a running app that cannot be closed (or that the user chose not to close) now also end an NSIS installer with exit code 2 explicitly, like its other aborts _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_
- Fix(pnpm-collector): read the app's own package.json from its directory so an app named like one of its dependencies no longer loses production dependencies from the asar _[`#10278`](https://github.com/electron-userland/electron-builder/pull/10278) [`581e6f5`](https://github.com/electron-userland/electron-builder/commit/581e6f55cd1e11dca7ea7743e18c7c72f687698d) [@claude](https://github.com/apps/claude)_
- Chore: replace ESLint and Prettier with oxlint and oxfmt _[`#10240`](https://github.com/electron-userland/electron-builder/pull/10240) [`a578e53`](https://github.com/electron-userland/electron-builder/commit/a578e53441ede7f6fb3e9d69292dc135ef37ed17) [@claude](https://github.com/apps/claude)_
- Refactor: replace deprecated recursive rmdir _[`#10146`](https://github.com/electron-userland/electron-builder/pull/10146) [`ecde932`](https://github.com/electron-userland/electron-builder/commit/ecde93298dbf7ba0063d4733584aa07910e8d718) [@OskarEichler](https://github.com/OskarEichler)_
- Fix: merge the update info of a target into `latest*.yml` with `deepAssign` _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis): the nsis-web installer copies, verifies and, if needed, downloads its app package before it removes the installed version, so a refused package, a `--package-file` package that cannot be copied, or a failed or cancelled download leaves the installed version in place. Because the download can take a while, a run that isn't an update (`--updated`) then checks again for the running app, with the same prompt as at the start (Cancel aborts with exit code 2), before the old uninstaller would close it without asking _[`#10264`](https://github.com/electron-userland/electron-builder/pull/10264) [`c8ca1ac`](https://github.com/electron-userland/electron-builder/commit/c8ca1ac573f2160cf1c15a9e8c028b60960a94df) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`6e84132`](https://github.com/electron-userland/electron-builder/commit/6e841322856c4d3aca91ae0783aa38f61fe21a40) [`ec9135d`](https://github.com/electron-userland/electron-builder/commit/ec9135d0626879479ffa4235006f06b14375cc43) [`4bc95cc`](https://github.com/electron-userland/electron-builder/commit/4bc95cce39b2862e798365dc4687443e64f001a1) [`2f6d7d1`](https://github.com/electron-userland/electron-builder/commit/2f6d7d1c4bd8965909cf2e2fabbed95dc7c78d80) [`7619d08`](https://github.com/electron-userland/electron-builder/commit/7619d08a1c02049b0dd40e043346e5263c0a3e50) [`ec9135d`](https://github.com/electron-userland/electron-builder/commit/ec9135d0626879479ffa4235006f06b14375cc43) [`ec9135d`](https://github.com/electron-userland/electron-builder/commit/ec9135d0626879479ffa4235006f06b14375cc43) [`a578e53`](https://github.com/electron-userland/electron-builder/commit/a578e53441ede7f6fb3e9d69292dc135ef37ed17) [`871e622`](https://github.com/electron-userland/electron-builder/commit/871e622e56f8fc77682eb17bba37341ac9f31188) [`63de366`](https://github.com/electron-userland/electron-builder/commit/63de366290b074ce163070a3399a648062bcc0ad)

</small>

- `builder-util@27.0.0-alpha.10`
- `builder-util-runtime@10.0.0-alpha.9`
- `electron-publish@27.0.0-alpha.10`
- `dmg-builder@27.0.0-alpha.10`
- `electron-builder-squirrel-windows@27.0.0-alpha.10`

</details>

## 27.0.0-alpha.9

### Major Changes

- Fix(nsis): correct the `customInstallMode` macro guard casing in `multiUserUi.nsh`. The guard previously checked `!ifmacrodef customInstallmode` (lowercase `m`) while the documentation and the adjacent `!insertmacro customInstallMode` call use `customInstallMode`; it now checks `customInstallMode`, matching the documented macro name. Applications that define the macro with the documented casing now have it reliably applied on the install-mode page of assisted multi-user installers. Applications that defined the macro under the exact lowercase name `customInstallmode` relied on undocumented behavior — rename the definition in your custom NSIS scripts (e.g. `build/installer.nsh`) to `customInstallMode`. _[`#10161`](https://github.com/electron-userland/electron-builder/pull/10161) [`66eb52c`](https://github.com/electron-userland/electron-builder/commit/66eb52cd85f975c04f6cfe1cfc89c15fd98cd07d) [@claude](https://github.com/apps/claude)_
- Feat(squirrel-windows)!: inline installer logic; remove electron-winstaller dependency and its vendored binaries _[`#9830`](https://github.com/electron-userland/electron-builder/pull/9830) [`0fdbba6`](https://github.com/electron-userland/electron-builder/commit/0fdbba62d48fe6dcd2fcce5b3e5ac028a96417c9) [@mmaietta](https://github.com/mmaietta)_

  BREAKING: the `squirrelWindows.customSquirrelVendorDir` option has been removed. Supply a custom Squirrel vendor bundle with the `toolsets.squirrel` config (a `ToolsetCustom` object) instead — it goes through the same rcedit/WiX provisioning as the default bundle.

- Feat(mac)!: stop granting `com.apple.security.cs.allow-unsigned-executable-memory` and `com.apple.security.cs.disable-library-validation` by default; nested binaries now use `@electron/osx-sign`'s Chromium-derived per-file defaults, MAS builds fall back to its sandboxed defaults, ad-hoc builds get a dedicated entitlements file, and a post-sign check warns about foreign-signed binaries in `app.asar.unpacked` _[`#10181`](https://github.com/electron-userland/electron-builder/pull/10181) [`f02576d`](https://github.com/electron-userland/electron-builder/commit/f02576d7759ffa510d1189abc6e9b904e91864db) [@mmaietta](https://github.com/mmaietta)_

### Minor Changes

- Feat(nsis): `differentialPackage: "store-asar"` — store `resources/app.asar` uncompressed (7-Zip `Copy`) in the differential-aware app package so a small app-code change costs a proportionally small differential download instead of re-downloading the entire recompressed asar (measured on a ~32 MB asar: 0.2% instead of 100% for a one-line change). `nsis.differentialPackage` is widened to `boolean | "compressed" | "store-asar"`: `false` disables differential support as before, `"store-asar"` opts into the stored asar, and everything else (`true`, `"compressed"`, unset) keeps today's fully compressed differential package. Backed by a generic `ArchiveOptions.storedPaths` in `archive()`. _[`#10186`](https://github.com/electron-userland/electron-builder/pull/10186) [`c53a27f`](https://github.com/electron-userland/electron-builder/commit/c53a27fdab0a92fd05cb5d095935da90318ba87e) [@imlucas](https://github.com/imlucas)_
- Feat: v27 upgrade guardrails: make every breaking change self-announcing _[`#10182`](https://github.com/electron-userland/electron-builder/pull/10182) [`318f6fb`](https://github.com/electron-userland/electron-builder/commit/318f6fb93f9a6f92231320aa876db9e66bd78b6a) [@mmaietta](https://github.com/mmaietta)_
- Feat(dmg): allow "position" as a dmg.contents type3 _[`#10183`](https://github.com/electron-userland/electron-builder/pull/10183) [`e331645`](https://github.com/electron-userland/electron-builder/commit/e3316455022434d9153dd7f61c6e853068715482) [@Laruxo](https://github.com/Laruxo)_
- Feat(nsis): more flexible custom script includes (#9112) _[`#10161`](https://github.com/electron-userland/electron-builder/pull/10161) [`66eb52c`](https://github.com/electron-userland/electron-builder/commit/66eb52cd85f975c04f6cfe1cfc89c15fd98cd07d) [@claude](https://github.com/apps/claude)_

  - `nsis.include` (and `nsisWeb.include`) now also accepts an array of paths — every entry is resolved relative to the build resources directory first, then the project directory, and all scripts are included in order.
  - The build resources directory is now always registered via `!addincludedir`, so custom scripts can `!include` sibling files by name even when the main include is auto-discovered.
  - The portable target now honors an explicitly set `portable.include` (string or array). It still does **not** auto-discover `build/installer.nsh`, so existing portable builds are unaffected.
  - Both `build/x86-unicode` and `build/x86-ansi` user plugin directories are now registered (each when it exists) instead of only the one matching the `unicode` option, matching the documented behavior.
  - Fixed the `!ifmacrodef customInstallmode` case mismatch in `multiUserUi.nsh` to match the documented `customInstallMode` macro name (NSIS macro-name matching is case-insensitive, so this is a consistency fix).

- Feat(security): signed update manifests (Ed25519) with trust lists and multi-signature manifests _[`#9877`](https://github.com/electron-userland/electron-builder/pull/9877) [`d45536f`](https://github.com/electron-userland/electron-builder/commit/d45536f74e63e5c19dd4a590238521f6315812f5) [@mmaietta](https://github.com/mmaietta)_

  Optional Ed25519 signing of auto-update manifests (`latest*.yml`). When signing keys are configured
  (`updateManifest.signingKey`/`signingKeyFile` in config, or `ELECTRON_BUILDER_UPDATE_SIGN_KEY`/`ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE`
  env vars), each manifest is signed over its integrity-critical fields and the matching public keys are
  embedded into `app-update.yml` (both resolved from the same keys on the platform packager, so signing and
  embedding cannot disagree). electron-updater verifies the signature before downloading and refuses to
  update on tamper/missing-signature (fail-closed). Opt-in: when no public key is configured, verification is
  skipped with a one-time warning. New CLI: `electron-builder create-update-key` (prints the public key and its key id).

  Key rotation without a flag day: an install trusts a **list** of public keys (`updateManifestPublicKey` is a
  string or an array; `updateManifest.publicKey`, `signingKey` and `signingKeyFile` accept arrays, a PEM value may
  hold several concatenated keys, and `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` accepts several paths joined with
  the OS path delimiter), and a manifest may carry **several signatures** (`signatures: [{ keyId, signature }]`,
  one per signing key, next to the legacy `signature` of the first key). A manifest is accepted when any trusted
  key validates any of its signatures, so a release signed with `[old, new]` verifies on installs that trust
  either. `AppUpdater.updateManifestPublicKey` accepts a string or an array. A build-time warning flags an
  explicit `publicKey` list that contains none of the signing keys.

  Gating of the Linux package-manager signature-bypass flags landed separately as
  `AppUpdater.allowUnverifiedLinuxPackages` (#9990).

- Feat(toolsets)!: add `toolsets.wine: "system"` and make it what `"latest"` resolves to _[`#10184`](https://github.com/electron-userland/electron-builder/pull/10184) [`49cb865`](https://github.com/electron-userland/electron-builder/commit/49cb86582f04e914bd1a234299465e01c7ff68a6) [@mmaietta](https://github.com/mmaietta)_

  `"system"` runs Windows tools with the host `wine` on `PATH`, restoring the capability of the `USE_SYSTEM_WINE` env var removed in v27. The host-wine branch already existed but was reachable only on Linux, so macOS had no way to opt out of the downloaded bundle: `ToolsetCustom` requires the directory to contain a prebuilt `wine-home` prefix, which a real Wine installation does not have.

  **Behaviour change:** `"latest"` — the default — now resolves to `"system"` rather than the `"1.0.1"` bundle, so building a Windows target on macOS requires Wine to be installed (`brew install --cask wine-stable`). The published `wine@1.0.1` bundles ship no PE builtins (`lib/wine/<arch>-windows` is deleted at package time), so they cannot execute any Windows binary; `toolsets.wine: "1.0.1"` still resolves and downloads for anyone pinning it explicitly. Linux already defaulted to the host Wine.

  fix(msi): only emit `Icon="…"` on shortcuts and ProgIds when the app has an icon

  The MSI template declares `<Icon Id="…"/>` only when `iconPath` is set, but `MsiTarget` referenced that id unconditionally, so building an MSI for an app without an icon failed in `light.exe` with `LGHT0094: The identifier 'Icon:<Product>Icon.exe' could not be found`.

### Patch Changes

- Add internal `afterPackTestHook` packager option (test-only) that skips target builds once the app directory is assembled. _[`#10202`](https://github.com/electron-userland/electron-builder/pull/10202) [`7935fd5`](https://github.com/electron-userland/electron-builder/commit/7935fd536e31705cdd9a923cd36c68122130d614) [@claude](https://github.com/apps/claude)_
- Fix(node-module-collector): report empty package-manager output clearly and fall back to node*modules traversal when a collector throws (#10208) *[`#10210`](https://github.com/electron-userland/electron-builder/pull/10210) [`e87e86e`](https://github.com/electron-userland/electron-builder/commit/e87e86ea650d4368849ff4a918332310bb5c8200) [@claude](https://github.com/apps/claude)\_
- Fix: restore console logger after `electron/asar` failures _[`#10136`](https://github.com/electron-userland/electron-builder/pull/10136) [`e0ada9d`](https://github.com/electron-userland/electron-builder/commit/e0ada9d69c706cafd34150f70e13687c0676b6e8) [@OskarEichler](https://github.com/OskarEichler)_
- Fix: select the ARM64 application package in Windows ARM64 web installers, including ARM64-only and combined x64/ARM64 builds. Keep download and adjacent-package selection consistent. _[`#10196`](https://github.com/electron-userland/electron-builder/pull/10196) [`e68f9ce`](https://github.com/electron-userland/electron-builder/commit/e68f9ce400f6ade26ce871947b045172c0a6bf2e) [@davej](https://github.com/davej)_
- Ensure arch is passed to blockmap path macro expansion _[`#10075`](https://github.com/electron-userland/electron-builder/pull/10075) [`6be2795`](https://github.com/electron-userland/electron-builder/commit/6be279576bf22a6f7521b146f89fd7501839bc94) [@eliotschu](https://github.com/eliotschu)_
- Fix(flatpak): don't let `linux.files` corrupt the flatpak `files` option. `FlatpakTarget`'s `files` option (`[string, string][]` copy tuples) is merged with the shared `linux.files` option (a `string[]` of glob include/exclude patterns for general app packaging) via `getOptionsForTarget`'s `deepAssign`, which concatenates array properties instead of replacing them — so setting `linux.files` (the common case) silently corrupted the flatpak-specific `files` list. `@malept/flatpak-bundler` then destructured each entry as `[src, dest]`; for a plain glob string this iterates its characters instead, producing a bogus path and crashing the build with `ENOENT: no such file or directory, stat '<project-root>/*'`. The merged list is now filtered down to actual `[string, string]` tuples before being passed to `flatpak-bundler`. _[`#10209`](https://github.com/electron-userland/electron-builder/pull/10209) [`7b0f29b`](https://github.com/electron-userland/electron-builder/commit/7b0f29b07e7a7d193920b7336eb18d5cd1cc7d5b) [@oalfroukh](https://github.com/oalfroukh)_
- Fix(flatpak): read `flatpak.files` from the flatpak config directly so that a single-string or FileSet `linux.files` no longer throws in FlatpakTarget _[`#10227`](https://github.com/electron-userland/electron-builder/pull/10227) [`8278a19`](https://github.com/electron-userland/electron-builder/commit/8278a1914869c46e4e00a37007143adbb30c818b) [@claude](https://github.com/apps/claude)_
- Fix(mac): retain Electron's `LICENSE.electron.txt` and Chromium's `LICENSES.chromium.html` in the macOS `.app` bundle (`Contents/Resources`) instead of dropping them outside the bundle, matching the license files already shipped on Windows and Linux (#9407) _[`#10174`](https://github.com/electron-userland/electron-builder/pull/10174) [`de70642`](https://github.com/electron-userland/electron-builder/commit/de70642c688044e5dbbe9259b7923e6d83964a22) [@mmaietta](https://github.com/mmaietta)_
- Feat(migrate-schema): cover every v27 breaking config change _[`#10241`](https://github.com/electron-userland/electron-builder/pull/10241) [`6ebe0ac`](https://github.com/electron-userland/electron-builder/commit/6ebe0ac5077a5f41adb3a4e87c8f1a958ace16b1) [@claude](https://github.com/apps/claude)_

  `electron-builder migrate-schema` (static and JS/TS configs) now also rewrites the v26 shapes it previously left behind, which failed v27 schema validation on the next build:

  - platform-level `mac`/`mas`/`masDev`/`win`/`linux` `asarUnpack` → `<platform>.asar.unpack`, merging the root ASAR options in because a platform-level `asar` replaces the root one in v27; root ASAR keys that have no effect under `asar: false` are removed
  - `toolsets.*: null` entries are removed and the retired `toolsets.appimage: "1.0.2"` pin becomes `"1.0.3"`
  - `nativeRebuilder: "legacy"`, `electronDownload.force`, and v26 `null` ("unset") values on `mac.type` / `provisioningProfile` / `binaries` / `signIgnore` / `singleArchFiles` / `x64ArchFiles` are dropped instead of carried into keys that reject them; a hand-renamed `electronGet` still in the v26 shape is reshaped
  - GitHub publish entries are migrated in every section (e.g. `nsis.publish`), a non-empty `tagNamePrefix` next to `vPrefixedTagName` is kept (it won in v26), and an empty `tagNamePrefix` — ignored by v26 — becomes `"v"` with a warning so existing tag names do not change
  - `win.signAndEditExecutable: false` also maps to `win.sign: false` (it skipped signing in v26), and `win.signtoolOptions` / `win.azureSignOptions` under disabled signing are dropped with a warning instead of producing an invalid config
  - `snap` options the `snapcraft.core24` shape does not support are dropped with a warning

  It warns about `squirrelWindows.customSquirrelVendorDir` (not mechanically migratable) and prints an advisory for `mac`/`mas`/`masDev` configs that rely on the tightened default entitlements. The build-time legacy-config guard now also names `squirrelWindows.customSquirrelVendorDir` and `electronGet.force`, and the `USE_SYSTEM_WINE` removal message points at `toolsets.wine: "system"`.

- Perf: deduplicate concurrent module cache lookups _[`#10148`](https://github.com/electron-userland/electron-builder/pull/10148) [`0097e04`](https://github.com/electron-userland/electron-builder/commit/0097e04c190ea45d4fbfbd991b93b0de88f088e4) [@OskarEichler](https://github.com/OskarEichler)_
- Fix: parse GitHub repo shorthand correctly _[`#10153`](https://github.com/electron-userland/electron-builder/pull/10153) [`f42fbf6`](https://github.com/electron-userland/electron-builder/commit/f42fbf659bf0d3a9fc3a5fa5f269deb3431a5fda) [@OskarEichler](https://github.com/OskarEichler)_
- Fix: evaluate the node*modules directory filter lazily and only once per directory instead of a synchronous `lstat` per file; await async `onNodeModuleFile` hook results instead of treating the pending Promise as truthy (#10169) *[`#10178`](https://github.com/electron-userland/electron-builder/pull/10178) [`92ef45a`](https://github.com/electron-userland/electron-builder/commit/92ef45a4010dac25ca12e008a446754bca16e2de) [@claude](https://github.com/apps/claude)\_
- Fix: suppress the macOS 26 "Installer would like to access data from other apps" prompt when building `pkg` installers. macOS 26's Installer probes the current-user-home install domain while parsing the deprecated `<domains>` element — even when that domain is disabled — which makes Installer.app request `kTCCServiceSystemPolicyAppData` as soon as the user leaves the Introduction pane. `rootVolumeOnly="true"` is now added to `<options>` when both `allowAnywhere` and `allowCurrentUserHome` are `false`; the install domains reported by `installer -volinfo` / `-dominfo` are unchanged, and `<domains>` is still emitted verbatim. _[`#10193`](https://github.com/electron-userland/electron-builder/pull/10193) [`94814ed`](https://github.com/electron-userland/electron-builder/commit/94814ed3dfdb131fd45160f0b8dc618dd1a501d8) [@FE-Acmen](https://github.com/FE-Acmen)_
- Fix: resolve pnpm dependencies omitted from the `pnpm list --json` output by their declared range. Since pnpm 10.29.3 a repeated subtree is printed once and every later occurrence is a childless entry flagged `deduped: true`; the node-module collector recovered such an entry's dependencies by package name only, so when two versions of one package were installed the nested, version-conflicted copy was wired to the wrong version and its whole closure vanished from the packaged `node_modules` (the #8493 regression, e.g. `es5-ext@0.10.64` with `esniff`, `event-emitter` and `next-tick@1.1.0` dropped while the app pins `es5-ext@0.10.53`). The collector now resolves an omitted dependency against the dependent's declared range from its real store directory and takes the exact `name@version` entry, keeping the name-only match only as a fallback for `link:` dependencies, so version-conflicted transitive dependencies are no longer dropped with pnpm >= 10.29.3, 11 and 12. _[`#10200`](https://github.com/electron-userland/electron-builder/pull/10200) [`83cf98f`](https://github.com/electron-userland/electron-builder/commit/83cf98fb6a63282f284409a6c47bede2a68e16f9) [@claude](https://github.com/apps/claude)_
- Fix(pnpm-collector): find nested dependencies under the workspace root when the app is a package in a pnpm hoisted (`nodeLinker: hoisted`) workspace, instead of packaging an out-of-range hoisted copy _[`#10234`](https://github.com/electron-userland/electron-builder/pull/10234) [`a787a5a`](https://github.com/electron-userland/electron-builder/commit/a787a5a5544474c02557394958501b24f8bd4519) [@claude](https://github.com/apps/claude)_
- Fix(pnpm): bundle the transitive dependencies of a `link:`ed package. A located package is now resolved to its real directory before its own dependencies are searched for — in an isolated pnpm store those are siblings inside `.pnpm/<name>@<ver>/node_modules/`, reachable only from the link target — and a package that cannot locate itself by name (a workspace directory such as `packages/builder-util-runtime`) now has its dependencies read straight from that directory instead of contributing none. Previously an app whose `electron-updater` came from a local checkout shipped an asar missing `universalify`, `jsonfile` and `argparse`, and died at startup with `Cannot find module 'universalify'`. Dependencies that cannot be resolved are now reported in the collector log summary rather than skipped silently. _[`#10185`](https://github.com/electron-userland/electron-builder/pull/10185) [`125cde9`](https://github.com/electron-userland/electron-builder/commit/125cde9acaf70f355345519f2a528342a2bd0dff) [@mmaietta](https://github.com/mmaietta)_
- Fix: resolve the pnpm workspace root by walking up for `pnpm-workspace.yaml` instead of running `pnpm --workspace-root exec pwd`. `pwd` is POSIX-only, so on Windows the root silently resolved to `undefined`, `@electron/rebuild` searched only the app directory, and cross-architecture builds (e.g. `--x64 --arm64`) shipped transitive native modules such as `keytar` for the wrong architecture. When a workspace root is located but the package manager cannot be re-detected there, the located root is now kept and a warning is logged instead of dropping it. _[`#10188`](https://github.com/electron-userland/electron-builder/pull/10188) [`99b6c7f`](https://github.com/electron-userland/electron-builder/commit/99b6c7f1efe761bbd3d0582e158a8f1705f652a0) [@claude](https://github.com/apps/claude)_
- Chore(deps): update resedit to v3 _[`#9967`](https://github.com/electron-userland/electron-builder/pull/9967) [`06e0c23`](https://github.com/electron-userland/electron-builder/commit/06e0c23f0dbfe6ff6a250f6727037e5d5a75541e) [@mmaietta](https://github.com/mmaietta)_
- Chore(node-module-collector): remove unused `pnpm config list` hoisted detection from the base collector _[`#10232`](https://github.com/electron-userland/electron-builder/pull/10232) [`d5dcfa8`](https://github.com/electron-userland/electron-builder/commit/d5dcfa8be858a221dba415e8d6fe8c8c2a12e5bf) [@claude](https://github.com/apps/claude)_
- Fix(snap): stop generating duplicate desktop entries for core24 snaps. Keep the generated `snap/gui` entry and its configured `desktopName`. _[`#10176`](https://github.com/electron-userland/electron-builder/pull/10176) [`5f6c32a`](https://github.com/electron-userland/electron-builder/commit/5f6c32afec92c4c24c74094c84771740d30c7687) [@atirna](https://github.com/atirna)_
- Chore(deps): update dependency toml to v4 [security] _[`#10175`](https://github.com/electron-userland/electron-builder/pull/10175) [`7f5014d`](https://github.com/electron-userland/electron-builder/commit/7f5014ddfd89f5eae83b433727cf6fb6addf1e5f) [@renovate](https://github.com/apps/renovate)_
- Fix: log dynamic import failures _[`#10154`](https://github.com/electron-userland/electron-builder/pull/10154) [`2a964ee`](https://github.com/electron-userland/electron-builder/commit/2a964eea0e43838cb62494357726f538f5cc2993) [@OskarEichler](https://github.com/OskarEichler)_
- Extract the nsis-web `APP_PACKAGE_URL` define resolution into an internal `configureWebInstallerAppPackageUrl` helper (no behaviour change) so it can be unit-tested without packaging. _[`#10205`](https://github.com/electron-userland/electron-builder/pull/10205) [`77dff15`](https://github.com/electron-userland/electron-builder/commit/77dff159e835124accd647c6fa326f5340f38df6) [@claude](https://github.com/apps/claude)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`6be2795`](https://github.com/electron-userland/electron-builder/commit/6be279576bf22a6f7521b146f89fd7501839bc94) [`ce9ee68`](https://github.com/electron-userland/electron-builder/commit/ce9ee68da690305e326e22927126327da6644392) [`318f6fb`](https://github.com/electron-userland/electron-builder/commit/318f6fb93f9a6f92231320aa876db9e66bd78b6a) [`e331645`](https://github.com/electron-userland/electron-builder/commit/e3316455022434d9153dd7f61c6e853068715482) [`b370bdb`](https://github.com/electron-userland/electron-builder/commit/b370bdb621eeb78a25fc6a9aefa3088f1ebe3077) [`0fdbba6`](https://github.com/electron-userland/electron-builder/commit/0fdbba62d48fe6dcd2fcce5b3e5ac028a96417c9) [`206b2a6`](https://github.com/electron-userland/electron-builder/commit/206b2a66569a593772d0e79d7f6ff7a81e2833a3) [`d45536f`](https://github.com/electron-userland/electron-builder/commit/d45536f74e63e5c19dd4a590238521f6315812f5) [`6ab9a8c`](https://github.com/electron-userland/electron-builder/commit/6ab9a8c5fbed759e0c9e26064208c422c612b200)

</small>

- `dmg-builder@27.0.0-alpha.9`
- `electron-publish@27.0.0-alpha.9`
- `electron-builder-squirrel-windows@27.0.0-alpha.9`
- `builder-util-runtime@10.0.0-alpha.8`
- `builder-util@27.0.0-alpha.9`

</details>

## 27.0.0-alpha.8

### Major Changes

- Fix(app-builder-lib): expand lower channels when the channel name has a suffix _[`#9998`](https://github.com/electron-userland/electron-builder/pull/9998) [`e2077cd`](https://github.com/electron-userland/electron-builder/commit/e2077cd8f7b0fb143ecd6c9574460a92a001ae46) [@ylkhayat](https://github.com/ylkhayat)_

  With `generateUpdatesFilesForAllChannels` enabled, the extra `alpha`/`beta` update files were only written when the channel was exactly `alpha`, `beta`, or `latest`. A per-arch feed configured as `channel: "${channel}-${arch}"` resolves to something like `beta-arm64`, which hit the default branch, so `alpha-arm64.yml` was never written and arm64 pre-release users stopped getting promoted. The base channel is now read off the front of the name and the suffix is reattached to the expanded channels, so `beta-arm64` yields `beta-arm64` and `alpha-arm64`, and `latest-arm64` yields all three.

  Breaking: a suffixed `beta-*`/`latest-*` channel now publishes 2–3 update files instead of 1, so a `latest-x64` publish overwrites `beta-x64.yml`/`alpha-x64.yml` in the same bucket. Turn off `generateUpdatesFilesForAllChannels` if you relied on suffixed channels staying single-file.

- Fix(linux): remove `http-parser` from the default pacman `depends` list. The package no longer exists in the official Arch Linux repositories (it is AUR-only since Node.js switched to llhttp), so packages built with the default configuration failed to install on stock Arch Linux and Manjaro with an unresolvable dependency — while `ldd` shows Electron apps have no runtime dependency on it (#9429). Every remaining entry in the default pacman list was verified to still resolve from the official Arch repositories (`libappindicator-gtk3` resolves via the `provides` of the official `libappindicator` package in `extra`), so no other entry was removed. _[`#10109`](https://github.com/electron-userland/electron-builder/pull/10109) [`64c2398`](https://github.com/electron-userland/electron-builder/commit/64c2398b4e749b0695e3efe4071c2b884bff4ba4) [@claude](https://github.com/apps/claude)_

  feat(linux): support the `"default"` keyword in `depends` for the fpm targets (`deb`, `rpm`, `pacman`), mirroring the snap target's `plugs`/`stagePackages`/`buildPackages` convention. `"default"` expands in place to the target's default depends list, so extras can be appended without repeating the defaults — e.g. `["default", "http-parser"]` restores `http-parser` on top of the defaults. The final list is deduplicated.

### Minor Changes

- Fix: return a descriptive result instead of a bare boolean from the signing chain, unified across the platform packagers as a single exported type. `SigningResult` (`"signed" | "signed:custom" | "skipped:no-certificate" | "skipped:filtered" | "skipped:disabled" | "skipped:unsupported"`, failures are still thrown) is now what `PlatformPackager.signApp` and the Windows/macOS signing paths report; sign managers' single sign attempts resolve to the `SignFileResult` subset (`"signed" | "signed:custom" | "skipped:no-certificate"`), and `WinPackager.signIf` extends it with `"skipped:filtered"` (excluded via `signExts`) and `"skipped:disabled"` (`sign: false`/`sign: null`), so callers and logs can distinguish why a file was not signed. The `isSignResultSigned` type guard tells the signed variants apart from the skips. Follow-up to #10082: _[`#10104`](https://github.com/electron-userland/electron-builder/pull/10104) [`5ce1625`](https://github.com/electron-userland/electron-builder/commit/5ce1625642794f1f7bf8cf9fe51dc73fc39451ad) [@claude](https://github.com/apps/claude)_
  - The unconditional `Signing <file>...` log line is removed — the sign managers already log `signing` with certificate details right before executing, so unsigned builds no longer look like they are signing.
  - The skip message now states the actual reason at info level (`signing skipped reason=no code signing certificate configured`) instead of a debug-level "no signing configuration found".
  - A file signed by a custom `win.sign` hook is now logged as `` signed with custom `sign` hook `` instead of being misattributed to `signtool.exe`.
  - `MacPackager.sign` reports the same type explicitly instead of a bare true/false (`"skipped:unsupported"` on non-mac hosts and pull-request CI guard, `"skipped:disabled"` for `sign`/`identity: null`, `"skipped:no-certificate"` when no identity is found, `"signed:custom"` for a custom `mac.sign` hook), and `MacTargetHelper.handleNullIdentity` returns `"skipped:disabled"` instead of `false`.
  - **Behavior change**: `WinPackager.signApp` and `MacPackager.signApp` previously discarded the per-file results and returned `true` unconditionally, so the `afterSign` hook fired even for fully unsigned builds. `signApp` now reports the combined real result (a signed result wins) — for unsigned builds, `afterSign` is skipped and the standard `skipping "afterSign" hook as no signing occurred, perhaps you intended "afterPack"?` warning is logged, matching the documented gating in `doSignAfterPack` and the mas/mas-dev behavior (#10071). Builds that relied on `afterSign` firing without any signing should move that logic to `afterPack`.

### Patch Changes

- Fix: update the 7-Zip toolset to `7zip@1.0.1`, which ships correct per-arch Windows binaries. `7zip@1.0.0` bundled the 32-bit `7za.exe` for every Windows arch, capping 7-Zip's memory at 1.75 GiB and breaking LZMA2 multithreading on win-x64/win-arm64 hosts (electron-userland/electron-builder-binaries#222). Checksums for all platform bundles are updated to the new release assets. _[`#10103`](https://github.com/electron-userland/electron-builder/pull/10103) [`44a10d4`](https://github.com/electron-userland/electron-builder/commit/44a10d43c486fbde12c5a19b04a2ce65e017c628) [@claude](https://github.com/apps/claude)_
- Docs: fix broken electron.build documentation links in readmes, TSDoc comments, and error messages — point auto-update, code-signing, and multi-platform-build references at their new `/docs/features/` locations, repair the `electron.build./` domain typo, and replace anchors that no longer exist (#10107) _[`#10111`](https://github.com/electron-userland/electron-builder/pull/10111) [`cf39086`](https://github.com/electron-userland/electron-builder/commit/cf39086fbb71e34d1fef0359a026697153e6ee3b) [@claude](https://github.com/apps/claude)_
- Fix(mac): pass the temporary keychain's own password to `security set-key-partition-list -k` instead of the certificate's import password. The import password is only valid for `security import -P`; `set-key-partition-list` authenticates against the keychain itself, so on macOS versions that verify the password, `CSC_LINK`-based signing failed with `SecKeychainUnlock: The user name or passphrase you entered is not correct` (see #10066). _[`#10101`](https://github.com/electron-userland/electron-builder/pull/10101) [`7abb30e`](https://github.com/electron-userland/electron-builder/commit/7abb30e393326676237862163a115c96e2f0e80d) [@amwyygyuge](https://github.com/amwyygyuge)_
- Fix(mac): bump linux-tools-mac toolset to 1.0.1, rebuilt on macOS 15 runners so its gtar/lzip/ar binaries run on macOS 15+ instead of requiring macOS 26; also download custom `toolsets.*.url` bundles from the configured URL as-is instead of appending the filename again (fixes #10084) _[`#10100`](https://github.com/electron-userland/electron-builder/pull/10100) [`f7e400b`](https://github.com/electron-userland/electron-builder/commit/f7e400ba6766165cce896b53fc55142bb48597d8) [@claude](https://github.com/apps/claude)_
- Fix: preserve Yarn Berry registry credentials _[`#10079`](https://github.com/electron-userland/electron-builder/pull/10079) [`16559d4`](https://github.com/electron-userland/electron-builder/commit/16559d4f214b184b6edd0812db97e41ecb79ab42) [@atirna](https://github.com/atirna)_
- Fix: emit `afterSign` hook for `mas`/`mas-dev` builds again. The MAS flow packs with `sign: false` and codesigns separately, which skipped the only `emitAfterSign` call site — the hook now fires after codesigning and before the installer `.pkg` is created, and the standard "skipping afterSign" warning is logged when signing does not occur (#9997) _[`#10071`](https://github.com/electron-userland/electron-builder/pull/10071) [`1d7b489`](https://github.com/electron-userland/electron-builder/commit/1d7b4890f32fef6e02215ae5137626a84d8259d9) [@claude](https://github.com/apps/claude)_
- Fix(nsis): detect and close app instances running from the previous per-user/per-machine install location, not only the new `$INSTDIR`, so a `perMachine` install over a running per-user installation no longer fails. The path match now also requires a trailing backslash so sibling directories with the same prefix are no longer matched, and a failure to uninstall the previous version now reports the real uninstaller error instead of the misleading "cannot be closed" dialog. _[`#10024`](https://github.com/electron-userland/electron-builder/pull/10024) [`8e95ad0`](https://github.com/electron-userland/electron-builder/commit/8e95ad0e00c866c8389ae295ac802ebd9954d2ca) [@claude](https://github.com/apps/claude)_
- Fix(nsis): a silent auto-update no longer hangs forever on an invisible dialog when the old version's uninstall fails. The uninstall-failure `MessageBox` (and the other silent-mode-reachable `MessageBox`es in the NSIS templates) now carry a `/SD IDOK` silent default, so in silent installs the dialog auto-selects OK and the installer exits with its failure exit code instead of blocking on a dialog nobody can see. _[`#10034`](https://github.com/electron-userland/electron-builder/pull/10034) [`4b455f7`](https://github.com/electron-userland/electron-builder/commit/4b455f7577c5a7112c7c00bfcb9cb26e3259a87f) [@claude](https://github.com/apps/claude)_
- Fix NSIS installer hang when the user's PowerShell profile contains interactive commands: run powershell.exe with -NoProfile -NonInteractive in allowOnlyOneInstallerInstance checks _[`#10051`](https://github.com/electron-userland/electron-builder/pull/10051) [`4070ce7`](https://github.com/electron-userland/electron-builder/commit/4070ce731159ede8239b8129fa9f177e2193b1ad) [@claude](https://github.com/apps/claude)_
- Fix: report the repository detected for `app-update.yml` at build time _[`#10081`](https://github.com/electron-userland/electron-builder/pull/10081) [`f2cfd5f`](https://github.com/electron-userland/electron-builder/commit/f2cfd5f3c147410495030e66f22dc1b336a5faec) [@maximilliangrand](https://github.com/maximilliangrand)_

  When a GitHub or Bitbucket publish configuration omits `owner`/`repo`, electron-builder fills them in from the repository info (`package.json` `repository`, CI env vars, then `.git/config`) and writes the result into `app-update.yml` inside the packaged app, where it becomes the update feed for every installed copy. Until now nothing in the build output said which repository had been chosen - not even at `DEBUG=electron-builder`, which logged the pre-resolution `owner=undefined project=undefined`.

  The build now logs the resolved `provider`/`owner`/`repo` (or `slug` for Bitbucket) once per build, together with the `source` the repository was detected from. A repository taken from the `package.json` `repository` field is deliberate configuration and is reported at info level; one picked up from CI environment variables or `.git/config` is reported at warn level. Nothing about what gets written to `app-update.yml` changes, and builds that already specify `owner`/`repo` explicitly are unaffected.

- Fix: actually retry transient Electron/toolset download failures. The download retry predicate only matched builder-util-runtime's `HttpError` and errors with a top-level `code`, but `@electron/get` v5 throws its own `HTTPError` (fetch `Response` on `.response`, no `.code`) and undici wraps socket errors in `TypeError: fetch failed` with the code on `error.cause.code` — so GitHub 503s and connection resets failed immediately with zero retries. Downloads now retry with backoff on HTTP 5xx/429 and on transient network codes (ECONNRESET, ETIMEDOUT, ECONNREFUSED, EAI*AGAIN, EPIPE, UND_ERR_SOCKET, UND_ERR_CONNECT_TIMEOUT) *[`#10105`](https://github.com/electron-userland/electron-builder/pull/10105) [`c5c4ea1`](https://github.com/electron-userland/electron-builder/commit/c5c4ea138cfe5e17f7d80c0ba1a26bb99799861d) [@claude](https://github.com/apps/claude)\_
- Only log a file as 'signed' when signing actually succeeded _[`#10082`](https://github.com/electron-userland/electron-builder/pull/10082) [`4f84c6e`](https://github.com/electron-userland/electron-builder/commit/4f84c6e972e443d155cf80bbc849443060f120be) [@DiefBell](https://github.com/DiefBell)_
- Chore(deps): update dotenv and dotenv-expand _[`#9968`](https://github.com/electron-userland/electron-builder/pull/9968) [`038ea9f`](https://github.com/electron-userland/electron-builder/commit/038ea9f82c1b1967f742b012269d58c8b3cdfaf5) [@mmaietta](https://github.com/mmaietta)_
- Added slnx to default file exclusions _[`#9969`](https://github.com/electron-userland/electron-builder/pull/9969) [`4273546`](https://github.com/electron-userland/electron-builder/commit/427354611fe82b3106d0645a1e25e2de95330fdc) [@redwyre](https://github.com/redwyre)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`cf39086`](https://github.com/electron-userland/electron-builder/commit/cf39086fbb71e34d1fef0359a026697153e6ee3b)

</small>

- `builder-util-runtime@10.0.0-alpha.7`
- `dmg-builder@27.0.0-alpha.8`
- `electron-builder-squirrel-windows@27.0.0-alpha.8`
- `builder-util@27.0.0-alpha.8`
- `electron-publish@27.0.0-alpha.8`

</details>

## 27.0.0-alpha.7

### Major Changes

- Feat: fail builds on missing production dependencies by default. When node-module collection completes and a production dependency could not be resolved (`cannot find path for dependency` / `dependency not found on disk`), the build now fails with an error listing the complete set of missing dependencies, instead of logging warnings and producing a package that breaks at runtime with `MODULE_NOT_FOUND`. Configure via the new `allowMissingDependencies?: boolean | string[] | null` option: `true` restores the previous warn-only behavior, a `string[]` allows only the listed dependency names to be missing (bare package name, or exact `name@version`), and `false`/`null`/omitted (the default) fails on any missing production dependency. Missing optional dependencies (declared in `optionalDependencies`, e.g. `fsevents` on Linux/Windows, or platform-specific packages) are always allowed and never fail the build. Migration: builds that previously "succeeded" while logging `dependency not found on disk` / `cannot find path for dependency` warnings will now fail — fix the underlying installation issue, list the affected dependency names in `allowMissingDependencies`, or set `allowMissingDependencies: true` to keep the old behavior. _[`#10073`](https://github.com/electron-userland/electron-builder/pull/10073) [`2158350`](https://github.com/electron-userland/electron-builder/commit/21583509ffdbb4a3225b7b3a40c275855d15beba) [@claude](https://github.com/apps/claude)_

### Minor Changes

- Feat: warn on silently skipped update signature verification and validate `publisherName` against the signing certificate at build time _[`#10056`](https://github.com/electron-userland/electron-builder/pull/10056) [`331afdd`](https://github.com/electron-userland/electron-builder/commit/331afdd30bd59aa0185f7df31b5712e62a5acfbf) [@claude](https://github.com/apps/claude)_

  Two guards around Windows update signature verification:

  - **electron-updater**: when `app-update.yml` exists but contains no `publisherName`, the updater used to skip signature verification (including custom `verifyUpdateCodeSignature` hooks) completely silently. It now logs a warning explaining that verification was skipped, how to fix it (sign the build so `publisherName` is derived automatically, or set `win.publisherName` explicitly), and that this fail-open behavior is deprecated: electron-builder v28 will treat a missing `publisherName` as a verification failure (fail-closed). The no-`app-update.yml` path (unpackaged/dev mode) stays silent.
  - **app-builder-lib**: when `publisherName` is explicitly configured and the subject of the local code signing certificate is known, the build now fails with a clear error if none of the configured names match the certificate (same DN-subset/CN matching semantics as the updater's verifier; any one of multiple configured names matching passes, so certificate-rotation setups keep working). This catches signing with the wrong certificate at build time instead of at update time. The check is skipped whenever the actual signing certificate's subject is not genuinely known (custom `sign` hooks, Azure Trusted Signing, PKCS#11 without an extractable certificate, x509 files without a CN), and `publisherName: null` remains a pure opt-out.

- Feat: restore `mac.sign.type` (removed in #9889 without a working replacement). An explicit `sign.type` now selects development certificates (`Mac Developer` / `Apple Development`) and embeds matching development provisioning profiles on any mac build flavor; the default is still derived from the target (`mas-dev` → `development`, otherwise `distribution`). A `mas` build with `sign.type: "development"` also skips the MAS `.pkg` installer, matching v26 behavior. Docs and the `migrate-schema` `type` → `sign.type` move now match the implementation. _[`#10065`](https://github.com/electron-userland/electron-builder/pull/10065) [`0011184`](https://github.com/electron-userland/electron-builder/commit/0011184b69300a2e69fa322139e0343796620c57) [@claude](https://github.com/apps/claude)_
- Feat: validate `to` destinations in `extraFiles`/`extraResources` file sets. An absolute `to` path (POSIX, Windows drive-letter, or UNC) or a relative `to` that escapes the build output directory now fails the build with a clear `InvalidConfigurationError` instead of silently copying files outside the package onto the build machine. Relative hops that stay inside the build output directory (e.g. `to: "../Frameworks"` from `Contents/Resources` on macOS) keep working. The error suggests the fpm file-mapping syntax (`"deb": { "fpm": ["src=/abs/dest"] }`) for users who want absolute in-package paths on deb/rpm. _[`#10062`](https://github.com/electron-userland/electron-builder/pull/10062) [`c0b8235`](https://github.com/electron-userland/electron-builder/commit/c0b8235d7f86d90ffe7218765115b6948b180739) [@claude](https://github.com/apps/claude)_

### Patch Changes

- Feat: support fully offline (air-gapped) Electron downloads by picking up a locally seeded `SHASUMS256.txt-<version>` at the Electron cache root and passing it to `@electron/get` as inline checksums, suppressing the mandatory network fetch of `SHASUMS256.txt` that failed air-gapped builds even with a fully seeded cache (#10039) _[`#10046`](https://github.com/electron-userland/electron-builder/pull/10046) [`362a01f`](https://github.com/electron-userland/electron-builder/commit/362a01f802d4c89d4a586c1704ecd81325f7b2de) [@claude](https://github.com/apps/claude)_
- Fix: allow parentheses in AppImage executable, product, and license file names. Before, product names like `Zoo Design Studio (Staging)` failed AppImage builds with "productFilename contains characters that cannot be safely used in file paths" — a regression from the Go pipeline, which accepted them. After, names containing `(` and `)` build again; parentheses are legal in Linux filenames and inert inside the double-quoted bash strings of the generated AppRun launcher, while genuinely dangerous characters (`$`, backticks, quotes, slashes) remain rejected. _[`#10050`](https://github.com/electron-userland/electron-builder/pull/10050) [`f39edbb`](https://github.com/electron-userland/electron-builder/commit/f39edbbea6b349b51d3569da15377bac8e60fbfd) [@claude](https://github.com/apps/claude)_
- Fix: classic-confinement core24 snaps no longer get default plugs or a generated layout, which the snap store review rejects _[`#10060`](https://github.com/electron-userland/electron-builder/pull/10060) [`e37cb17`](https://github.com/electron-userland/electron-builder/commit/e37cb170efe643ddd5a7e28e1a7fcb3271300e97) [@claude](https://github.com/apps/claude)_
- Fix(mac): bump icons toolset to 1.2.3 so small ICNS sizes are written as ic04/ic05 ARGB instead of PNG-in-icp4/icp5/icp6, which macOS renders as noise at 16/32px (fixes corrupted Finder/DMG icons) _[`#10087`](https://github.com/electron-userland/electron-builder/pull/10087) [`c8d24ae`](https://github.com/electron-userland/electron-builder/commit/c8d24aea5e4c03c073a076ec6a1e22ac5b892802) [@claude](https://github.com/apps/claude)_
- Fix: validate the resolved installed electron-updater version instead of the declared specifier, fixing false "At least electron-updater 4.0.0" errors for pnpm `catalog:`/`workspace:` specifiers _[`#10019`](https://github.com/electron-userland/electron-builder/pull/10019) [`0fdb4cb`](https://github.com/electron-userland/electron-builder/commit/0fdb4cb4fd08a2adb7a64dce2a0c347b235e8192) [@claude](https://github.com/apps/claude)_
- Fix: multithread the deb payload compression. fpm's deb path pipes GNU `tar -J` exporting only `XZ_OPT=-<level>`, so `data.tar` compressed single-threaded while rpm already defaults to multithreaded `xzmt` (measured on the same 6.4 GiB tree in one run: deb 1,059 s vs rpm 171 s). Export `XZ_DEFAULTS=-T0` for the deb fpm invocation (xz parses it before `XZ_OPT`, keeping the compression level unchanged; an operator-provided `XZ_DEFAULTS` wins). _[`#10049`](https://github.com/electron-userland/electron-builder/pull/10049) [`b276f7a`](https://github.com/electron-userland/electron-builder/commit/b276f7a859b32721b0c9950484bbef8597bad8f7) [@xpolb01](https://github.com/xpolb01)_
- Fix: classify missing declared-optional dependencies (e.g. `fsevents` on Linux/Windows) as missing optional dependencies in the pnpm collector, instead of warning `dependency not found on disk` _[`#10073`](https://github.com/electron-userland/electron-builder/pull/10073) [`2158350`](https://github.com/electron-userland/electron-builder/commit/21583509ffdbb4a3225b7b3a40c275855d15beba) [@claude](https://github.com/apps/claude)_
- Fix: don't mutate shared UpdateInfo.files when applying GitHub safeArtifactName, which leaked the GitHub-safe file name into other publish providers' update metadata _[`#10013`](https://github.com/electron-userland/electron-builder/pull/10013) [`951e177`](https://github.com/electron-userland/electron-builder/commit/951e17796d98a72d0058bf629d1ca492f06e50c5) [@claude](https://github.com/apps/claude)_
- Fix: prevent infinite recursion in node module collection when a package depends on itself (e.g. `libsql@0.3.19` via `@prisma/adapter-libsql` -> `@libsql/client`), which caused npm-based builds to hang at `searching for node modules` and eventually crash with a JavaScript heap out-of-memory error (#10068) _[`#10070`](https://github.com/electron-userland/electron-builder/pull/10070) [`075efcf`](https://github.com/electron-userland/electron-builder/commit/075efcf2725a733aa25bb115801dee62e85a5594) [@claude](https://github.com/apps/claude)_
- Security hardening and a migrate-schema fix: _[`#10036`](https://github.com/electron-userland/electron-builder/pull/10036) [`b87a0b7`](https://github.com/electron-userland/electron-builder/commit/b87a0b7a533eef1711e600864f2540dc163176d7) [@mmaietta](https://github.com/mmaietta)_

  - `builder-util` `removePassword`: redact single-letter/URI secret flags (`security … -k <password>`, `osslsigncode -key <pkcs11-uri?pin-value=…>`) and whitespace-containing secrets in debug logs, and make the `/b … /c` block-redaction regex ReDoS-safe.
  - `builder-util-runtime` `httpExecutor`: fix the non-functional `maxRedirects` guard (the redirect counter was never advanced), so a redirect loop from a malicious feed/mirror no longer hangs the updater.
  - `electron-updater` `GitLabProvider`: only forward the GitLab token to the channel-file request when its URL is same-origin as the API host, so an off-host/`http://` `direct_asset_url` in the release JSON cannot exfiltrate the token.
  - `app-builder-lib`: defense-in-depth hardening — validate `executableName` before interpolating it into the generated Flatpak launcher, contain custom-toolset extraction within the cache dir, and XML-escape MSI file-association `ext`/`description`.
  - `electron-builder` `migrate-schema`: auto-remove the removed `linux.syncDesktopName` flag.

- Fix: don't bundle workspace node*modules when the app has no production dependencies *[`#10035`](https://github.com/electron-userland/electron-builder/pull/10035) [`f5babad`](https://github.com/electron-userland/electron-builder/commit/f5babad91b1dea5370aa7a28b727b31e6172b6a1) [@claude](https://github.com/apps/claude)\_

  Before: packaging an app that declares zero production dependencies (e.g. everything is bundled by a JS bundler) from inside a monorepo skipped the app's own empty `node_modules`, climbed to the workspace root, and copied the entire hoisted workspace `node_modules` into `app.asar`.

  After: an app with no production dependencies (neither in its `package.json` nor added via `extraMetadata`) bundles no `node_modules` at all — the collection step is skipped with an informational log message.

<details><summary>Updated 5 dependencies</summary>

<small>

[`b87a0b7`](https://github.com/electron-userland/electron-builder/commit/b87a0b7a533eef1711e600864f2540dc163176d7)

</small>

- `builder-util@27.0.0-alpha.7`
- `builder-util-runtime@10.0.0-alpha.6`
- `dmg-builder@27.0.0-alpha.7`
- `electron-builder-squirrel-windows@27.0.0-alpha.7`
- `electron-publish@27.0.0-alpha.7`

</details>

## 27.0.0-alpha.6

### Major Changes

- Feat(dmg): default DMG `filesystem` to APFS _[`#9978`](https://github.com/electron-userland/electron-builder/pull/9978) [`c5806fe`](https://github.com/electron-userland/electron-builder/commit/c5806fee5f4f2c4be66b50cbfaac4e6da4153db6) [@mmaietta](https://github.com/mmaietta)_

  BREAKING CHANGE: The default DMG volume filesystem changed from `HFS+` to `APFS`. APFS is the modern macOS filesystem and produces smaller, faster-to-mount images on current macOS. If you must support pre-10.13 (High Sierra) macOS, which cannot mount APFS volumes, set `dmg.filesystem: "HFS+"` explicitly.

- Feat: build-time packages (`electron`, `electron-builder`) listed in `dependencies` are now excluded from the packaged app (logged once) instead of failing the build, configurable via the new `ignoredProductionDependencies` option. BREAKING: removed the `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` env var — `electron-builder` is excluded by default; drop a name from `ignoredProductionDependencies` to bundle it. _[`#9994`](https://github.com/electron-userland/electron-builder/pull/9994) [`0721e95`](https://github.com/electron-userland/electron-builder/commit/0721e95e844a8b09179ffc3cbdfd905e1f301f9e) [@liamcmitchell](https://github.com/liamcmitchell)_
- Fix(mac): keep `CFBundleName` and helper app bundle names consistent so Electron resolves helper apps on modern macOS _[`#9962`](https://github.com/electron-userland/electron-builder/pull/9962) [`e5db1a0`](https://github.com/electron-userland/electron-builder/commit/e5db1a0ba2674a1c5dc81fad9aeb107d57a245b1) [@mmaietta](https://github.com/mmaietta)_

  - macOS product and executable names are no longer normalized to NFD. The `.app` bundle, the helper bundles, and `CFBundleName` now all use the product name exactly as configured, which is required for Electron's helper-app lookup (`${CFBundleName} Helper.app`).
  - macOS builds now require `productName` and `executableName` to be usable as a bundle name without any filename sanitization. A name that would otherwise be silently altered (for example one containing `/`, `\`, `:`, `*`, control characters, or trailing dots/spaces) now fails with a clear configuration error so you can choose a valid name.

- Feat(updater): gate legacy top-level manifest `path`/`sha512` behind `electronUpdaterCompatibility` _[`#9992`](https://github.com/electron-userland/electron-builder/pull/9992) [`2c10f1f`](https://github.com/electron-userland/electron-builder/commit/2c10f1fe9c409379208aa5c0a5bc102689fb5cb6) [@mmaietta](https://github.com/mmaietta)_

  BREAKING CHANGE: The legacy top-level `UpdateInfo.path` / `UpdateInfo.sha512` fields are now written to `latest*.yml` only when the declared `electronUpdaterCompatibility` semver range intersects electron-updater versions `<2.16.0` (previously they were written unconditionally), mirroring how the Windows `sha2` field is gated; the legacy `latest-mac.json` is likewise emitted only when the range intersects `<2.0.0`. The default `electronUpdaterCompatibility` is now `>=2.16` (previously `>=2.15`), so none of the legacy fields are emitted by default. Both fields are now optional on the `UpdateInfo` type. Modern clients (electron-updater >=2.16) read the `files[]` array and are unaffected. If you still ship apps that embed electron-updater 1.x – 2.15, set `electronUpdaterCompatibility` to a range that includes them (e.g. `>=1.0.0`) so the legacy descriptor keeps being emitted.

### Minor Changes

- Feat(win): add msix target with .msixbundle and .msixupload support, MSIX-specific manifest features (Package Integrity, Windows Services), and shared winAppUtil helper module _[`#9808`](https://github.com/electron-userland/electron-builder/pull/9808) [`d94a099`](https://github.com/electron-userland/electron-builder/commit/d94a0999a5a77636319be6ce115cea8e9394ee8d) [@mmaietta](https://github.com/mmaietta)_
- Feat(dmg): support `ULMO` (lzma-compressed) disk image format, macOS 10.15+ _[`#10018`](https://github.com/electron-userland/electron-builder/pull/10018) [`eacce87`](https://github.com/electron-userland/electron-builder/commit/eacce87a177bdc8de9bd6bc7dce03ca48b3149dd) [@yyq1025](https://github.com/yyq1025)_
- Feat: add Cloudflare R2 publish provider _[`#9773`](https://github.com/electron-userland/electron-builder/pull/9773) [`a086ef3`](https://github.com/electron-userland/electron-builder/commit/a086ef37855406d0abe418ca1beeca605608b510) [@kyletaylored](https://github.com/kyletaylored)_
- Feat(nsis): self-identify install method via `resources/package-type` so nsis-web installs default `disableWebInstaller` to `false` _[`#9979`](https://github.com/electron-userland/electron-builder/pull/9979) [`7a0abca`](https://github.com/electron-userland/electron-builder/commit/7a0abca14439514fc817da609a169b9973c38864) [@mmaietta](https://github.com/mmaietta)_

  NSIS installers now write a `resources/package-type` marker (`nsis` or `nsis-web`) at install time, mirroring the existing Linux `package-type` mechanism. electron-updater's `NsisUpdater` reads this marker and, for `nsis-web` installs, pre-seeds `disableWebInstaller = false` so web-installer auto-updates keep working without the app wiring the flag by hand.

  This is a default only: an explicit `autoUpdater.disableWebInstaller = …` set by the app still wins, and a plain `nsis` marker leaves the secure `?? true` default (and the v27 grace-period warning) untouched. The marker is written by the installer script — the only build artifact that differs between `nsis` and `nsis-web` (the app payload is byte-identical, since both targets share one app archive). Only go-forward installs carry the marker; existing deployments are unaffected.

- Feat: fail fast with a clear configuration error when building Windows ia32 or Linux armv7l against Electron >= 44, which removed those builds (electron/electron#51816). Previously such builds died with an opaque 404 while downloading the Electron zip. Downgraded to a warning when a custom `electronDist` or Electron mirror is configured, since it may still provide 32-bit builds. Use `electronVersion` <= 43.x to keep building 32-bit (supported until the v43 series reaches end-of-life in January 2027). _[`#10032`](https://github.com/electron-userland/electron-builder/pull/10032) [`d56ada4`](https://github.com/electron-userland/electron-builder/commit/d56ada42fc3a4317dd83b8920abac3e07d967222) [@claude](https://github.com/apps/claude)_

### Patch Changes

- Fix(nsis): pack the app archive with a filter the install-time extractor can decode so the main executable and native binaries are reliably installed on x64 and arm64 (#9983) _[`#9988`](https://github.com/electron-userland/electron-builder/pull/9988) [`50d2296`](https://github.com/electron-userland/electron-builder/commit/50d2296e001e222723977b2ca8591a69d97d64f6) [@mmaietta](https://github.com/mmaietta)_
- Fix: don't empty the locales dir when `electronLanguages` uses bare language codes (e.g. `en` now keeps `en-US.pak`), refuse to delete every locale, and warn about entries that match nothing _[`#10007`](https://github.com/electron-userland/electron-builder/pull/10007) [`40ebb23`](https://github.com/electron-userland/electron-builder/commit/40ebb232810680ea661b327f5edf04ac2f0b814b) [@claude](https://github.com/apps/claude)_
- Fix: extract `.tar.7z` snap template archives through both compression layers. Since 26.15.0, default-config snap builds packed the template's inner tar as a single file instead of its contents (`desktop-init.sh` etc.), producing snaps that built successfully but failed at launch. The toolset cache directory name for `.tar.7z` archives also changes, so caches poisoned by the broken extraction are automatically re-fetched after upgrading. _[`#10003`](https://github.com/electron-userland/electron-builder/pull/10003) [`39df92f`](https://github.com/electron-userland/electron-builder/commit/39df92fd14d9a3788add09a3963028a48eed176e) [@claude](https://github.com/apps/claude)_
- Fix: ship `snapcraft` type declarations so `SnapOptions.d.ts` resolves for consumers _[`#9971`](https://github.com/electron-userland/electron-builder/pull/9971) [`d853e19`](https://github.com/electron-userland/electron-builder/commit/d853e193ff4c15ef7dec7596c771c7bff27081bf) [@mmaietta](https://github.com/mmaietta)_
- Fix: don't warn about missing com.apple.security.cs.disable-library-validation entitlement when the effective entitlements file already grants it (ad-hoc + hardened runtime builds) _[`#10029`](https://github.com/electron-userland/electron-builder/pull/10029) [`eeabbcb`](https://github.com/electron-userland/electron-builder/commit/eeabbcb85e6eb519af8543af861d10bf2bb79aa3) [@claude](https://github.com/apps/claude)_
- Fix: cache the pending publisher promise in `PublishManager` so concurrent artifact uploads share one publisher instead of racing to create duplicate GitHub draft releases _[`#10028`](https://github.com/electron-userland/electron-builder/pull/10028) [`e0bec44`](https://github.com/electron-userland/electron-builder/commit/e0bec44e7fb8e6449ab0462bac2671117d2aafeb) [@claude](https://github.com/apps/claude)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`6d55fad`](https://github.com/electron-userland/electron-builder/commit/6d55fadaa7bdd94fdcc323f638ed54b774f86f3a) [`c5806fe`](https://github.com/electron-userland/electron-builder/commit/c5806fee5f4f2c4be66b50cbfaac4e6da4153db6) [`a086ef3`](https://github.com/electron-userland/electron-builder/commit/a086ef37855406d0abe418ca1beeca605608b510) [`65f0403`](https://github.com/electron-userland/electron-builder/commit/65f04035f722199c7bbd5360f7ecbf2bf352a645) [`2c10f1f`](https://github.com/electron-userland/electron-builder/commit/2c10f1fe9c409379208aa5c0a5bc102689fb5cb6)

</small>

- `electron-publish@27.0.0-alpha.6`
- `dmg-builder@27.0.0-alpha.6`
- `builder-util-runtime@10.0.0-alpha.5`
- `electron-builder-squirrel-windows@27.0.0-alpha.6`
- `builder-util@27.0.0-alpha.6`

</details>

## 27.0.0-alpha.5

### Major Changes

- Feat: allow including default-excluded files (e.g. Wavefront `.obj`) by adding an explicit `files` glob such as `**/*.obj` (fixes #6126). BREAKING: removed the `disableDefaultIgnoredFiles` option — `electron-builder migrate-schema` strips it automatically; re-include specific files via `files` globs instead. _[`#9954`](https://github.com/electron-userland/electron-builder/pull/9954) [`a16fb6b`](https://github.com/electron-userland/electron-builder/commit/a16fb6bfdcf0352a6b127229b8f8254847d16df1) [@mmaietta](https://github.com/mmaietta)_
- Feat(toolsets): Adopt `"latest"` as the canonical "null"-state for every `ToolsetConfig` property, and make the toolset resolution logic resolve the unset state (`undefined` / `null` / `"latest"`) to the newest available bundle for each toolset. _[`#9939`](https://github.com/electron-userland/electron-builder/pull/9939) [`2669c2a`](https://github.com/electron-userland/electron-builder/commit/2669c2a7c7e9b6c3d8f7789362ffa5d7aac3fbf6) [@mmaietta](https://github.com/mmaietta)_
- Feat(toolsets)!: remove `USE_SYSTEM_FPM` env override; require an explicit custom toolset on Windows _[`#9958`](https://github.com/electron-userland/electron-builder/pull/9958) [`238f0f1`](https://github.com/electron-userland/electron-builder/commit/238f0f162282c996a101ff830edc210f9f25b6dc) [@mmaietta](https://github.com/mmaietta)_

  - Remove the `USE_SYSTEM_FPM` environment flag — the last of the `USE_SYSTEM_*` toolset overrides. To use a non-bundled fpm, configure `toolsets.fpm` with a custom toolset pointing at the directory containing the `fpm` executable, e.g. `{ url: "file:///opt/homebrew/bin" }`.
  - A custom toolset is now honored before the platform fallback in `getFpmPath()` and `getOsslSigncodeBundle()`, so an explicit override is respected on every platform (previously it was silently ignored on Windows).
  - On Windows with no custom toolset configured, `getFpmPath()` now throws `InvalidConfigurationError` instead of resolving a bare `fpm` from `$PATH`, closing a binary-hijack vector (`getOsslSigncodeBundle()` throws as defense-in-depth on the same path).

- Fix(nsis): Generate Windows file-association ProgIDs in a unique, Microsoft-compliant format derived from the product filename and app GUID (BREAKING: custom NSIS scripts hard-coding the previous `name`/`ext` ProgID must be updated) _[`#9241`](https://github.com/electron-userland/electron-builder/pull/9241) [`25e7b44`](https://github.com/electron-userland/electron-builder/commit/25e7b446bc752d3e0b28941bcb606a891d8f2842) [@sabonerune](https://github.com/sabonerune)_

### Minor Changes

- Feat(snap): support multi-arch `remote-build` via `buildFor: string[]` — one Launchpad job now produces and registers multiple snap artifacts _[`#9841`](https://github.com/electron-userland/electron-builder/pull/9841) [`ff467f9`](https://github.com/electron-userland/electron-builder/commit/ff467f93fd55f43409945402cb89389896c3dc9a) [@mmaietta](https://github.com/mmaietta)_
- Feat: promote Azure Trusted Signing and Snap Core24 out of Beta _[`#9949`](https://github.com/electron-userland/electron-builder/pull/9949) [`8f4be0a`](https://github.com/electron-userland/electron-builder/commit/8f4be0a4308f68fea4f76d6c1c2c8d0035266a87) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix(win): flaky `appOutDir` mutation created `elevate.exe` race condition for concurrent builds that included Squirrel target _[`#9852`](https://github.com/electron-userland/electron-builder/pull/9852) [`3cc43d2`](https://github.com/electron-userland/electron-builder/commit/3cc43d2379b314eacd96e2d948af3e1c0a74e3c9) [@mmaietta](https://github.com/mmaietta)_
- Chore(refactor): reducing duplicate code and extracting helper functions _[`#9947`](https://github.com/electron-userland/electron-builder/pull/9947) [`8f3d9fa`](https://github.com/electron-userland/electron-builder/commit/8f3d9fa442aae342c1c5d2a4448a687de1aff8df) [@mmaietta](https://github.com/mmaietta)_
- Docs: add a dedicated v27 breaking-changes reference page and point the invalid-config error (`schemaValidator`) and `migrate-schema` CLI output at it _[`#9955`](https://github.com/electron-userland/electron-builder/pull/9955) [`be6d996`](https://github.com/electron-userland/electron-builder/commit/be6d9963d25523d7aa74b2e532ce65cad9293d44) [@mmaietta](https://github.com/mmaietta)_
- Docs(win): expand JSDoc for all Windows code signing options (regenerating scheme.json) and modernize the code-signing docs — correct osslsigncode vs Wine, HSM dual-signing, and the "latest" winCodeSign toolset model _[`#9949`](https://github.com/electron-userland/electron-builder/pull/9949) [`8f4be0a`](https://github.com/electron-userland/electron-builder/commit/8f4be0a4308f68fea4f76d6c1c2c8d0035266a87) [@mmaietta](https://github.com/mmaietta)_
- Fix: bundle a workspace sub-package's production dependencies into app.asar when the package manager resolves to the workspace root _[`#9951`](https://github.com/electron-userland/electron-builder/pull/9951) [`39a5fd8`](https://github.com/electron-userland/electron-builder/commit/39a5fd874aea21f1d7e8bc4e961afe2edb8b632e) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`2669c2a`](https://github.com/electron-userland/electron-builder/commit/2669c2a7c7e9b6c3d8f7789362ffa5d7aac3fbf6) [`8f3d9fa`](https://github.com/electron-userland/electron-builder/commit/8f3d9fa442aae342c1c5d2a4448a687de1aff8df)

</small>

- `electron-builder-squirrel-windows@27.0.0-alpha.5`
- `builder-util@27.0.0-alpha.5`
- `builder-util-runtime@10.0.0-alpha.4`
- `electron-publish@27.0.0-alpha.5`
- `dmg-builder@27.0.0-alpha.5`

</details>

## 27.0.0-alpha.4

### Major Changes

- Feat: Remove `linux.syncDesktopName` — always sync the installed `.desktop` filename _[`#9908`](https://github.com/electron-userland/electron-builder/pull/9908) [`fae5232`](https://github.com/electron-userland/electron-builder/commit/fae52329c636d3640c68ba4db5db013ccfa42bc2) [@mmaietta](https://github.com/mmaietta)_

### Minor Changes

- Feat(linux): launch every Linux target (deb/rpm, AppImage, snap, flatpak) through a unified launcher entrypoint so `executableArgs` are applied consistently and the generated `.desktop` Exec key stays a plain command _[`#9922`](https://github.com/electron-userland/electron-builder/pull/9922) [`6a0f35a`](https://github.com/electron-userland/electron-builder/commit/6a0f35aa1e58a0c37794d1646927a1a881098913) [@mmaietta](https://github.com/mmaietta)_
- Introduce xml escaping for publisher, publisherDisplayName, displayName, description in appxmanifest.xml to avoid issues with xml preserverd characters _[`#9853`](https://github.com/electron-userland/electron-builder/pull/9853) [`deafee9`](https://github.com/electron-userland/electron-builder/commit/deafee9fe5f7bccbf52e73cd0c6085e767f921ce) [@regnete](https://github.com/regnete)_

### Patch Changes

- Fix(mac): resolve universal build failure with platform-specific single-arch dependencies (e.g. esbuild, `@esbuild/darwin-arm64`) _[`#9942`](https://github.com/electron-userland/electron-builder/pull/9942) [`b84a1f4`](https://github.com/electron-userland/electron-builder/commit/b84a1f40116287d852da4a5d7307c59b600effba) [@mmaietta](https://github.com/mmaietta)_

  Node modules are now filtered by their `package.json` `cpu`/`os` constraints against the target arch/platform, so host-installed single-arch binaries are no longer copied into mismatched single-arch builds. For `universal` macOS builds, both slices are kept symmetric and any single-arch binary that can't be lipo-merged — including host binaries inside packages that declare no `cpu`/`os` (such as esbuild's `bin/esbuild`) — is automatically reported to `@electron/universal` via `singleArchFiles` (merged with `mac.universal.singleArchFiles`), with a warning listing them. This fixes builds aborting with `Detected file "…" that's the same in both x64 and arm64 builds and not covered by the x64ArchFiles rule` (#9865, #9399).

- Chore: migrate usages of mkdtemp to utilize TmpDir to unify temp directory usage _[`#9907`](https://github.com/electron-userland/electron-builder/pull/9907) [`a82943a`](https://github.com/electron-userland/electron-builder/commit/a82943ace5737252c7f62d2c6b5f7c679d753a60) [@mmaietta](https://github.com/mmaietta)_
- Feat(nsis): add Hebrew (he) translations for one-click and assisted installer messages _[`#9927`](https://github.com/electron-userland/electron-builder/pull/9927) [`d21a771`](https://github.com/electron-userland/electron-builder/commit/d21a77117e4836cf8ef93b78210b67c86f053d6a) [@kdroidFilter](https://github.com/kdroidFilter)_

  Also add `he_IL` to `bundledLanguages` so Hebrew strings actually reach the built installer (fixes a pre-existing bug where Hebrew was never included in the default multi-language set).

- Fix(nsis): preserve `$(...)` LangString references in escaped NSIS define values (e.g. `shortcutName: "$(customSN)"`) _[`#9934`](https://github.com/electron-userland/electron-builder/pull/9934) [`344d156`](https://github.com/electron-userland/electron-builder/commit/344d156dd01c3427569b3cd1a37f43b8a5ff5990) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): retry the spurious "The batch file cannot be found." cmd.exe race during dependency install (idempotent, win32-guarded — real install failures still fail fast) _[`#9929`](https://github.com/electron-userland/electron-builder/pull/9929) [`9faa8c8`](https://github.com/electron-userland/electron-builder/commit/9faa8c8198f5e612d54ebcdd0904a74b338afb33) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): serialize concurrent signtool invocations to avoid intermittent "An error occurred while attempting to load the signing certificate" _[`#9920`](https://github.com/electron-userland/electron-builder/pull/9920) [`449e8d4`](https://github.com/electron-userland/electron-builder/commit/449e8d4da781af2550684809bbac3f4acafcc92e) [@mmaietta](https://github.com/mmaietta)_
- Fix: resolve failure modes surfaced on the Windows test shards (corepack log noise, icon-conversion memory exhaustion, and an associated signtool failure), plus a small structural cleanup of the install/collector code _[`#9935`](https://github.com/electron-userland/electron-builder/pull/9935) [`d22a6f7`](https://github.com/electron-userland/electron-builder/commit/d22a6f72dd8ddc1e945cc70719adfc373f605118) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`deafee9`](https://github.com/electron-userland/electron-builder/commit/deafee9fe5f7bccbf52e73cd0c6085e767f921ce)

</small>

- `builder-util-runtime@10.0.0-alpha.3`
- `builder-util@27.0.0-alpha.4`
- `dmg-builder@27.0.0-alpha.4`
- `electron-builder-squirrel-windows@27.0.0-alpha.4`
- `electron-publish@27.0.0-alpha.4`

</details>

## 27.0.0-alpha.3

### Major Changes

- Feat(win): Multi-mode Windows code signing under a unified `win.sign` key [HSM, PKCS#11, Azure Trusted Signing, Signtool] (BREAKING) _[`#9855`](https://github.com/electron-userland/electron-builder/pull/9855) [`a07139b`](https://github.com/electron-userland/electron-builder/commit/a07139b09030327aca597673dcbefd95690a5a18) [@mmaietta](https://github.com/mmaietta)_
- Feat: add updated wine 11.0 to toolsets config; `USE_SYSTEM_WINE` process.env override removed - use `CustomToolset` instead _[`#9898`](https://github.com/electron-userland/electron-builder/pull/9898) [`b832369`](https://github.com/electron-userland/electron-builder/commit/b83236991f50bd40db59ea754e64d86f55a96a92) [@mmaietta](https://github.com/mmaietta)_
- Chore: modernize macOS build config API and upgrade all `electron/____` dep updates _[`#9889`](https://github.com/electron-userland/electron-builder/pull/9889) [`4d4ba45`](https://github.com/electron-userland/electron-builder/commit/4d4ba45d334a0696df92fb71af8a4b168e7d491e) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix: add retry-tolerant `ensureDir` to address recurring flaky `ENOENT … mkdir '<cache>/fpm@2.2.1/…'` during concurrent toolset downloads _[`#9899`](https://github.com/electron-userland/electron-builder/pull/9899) [`ef61dd5`](https://github.com/electron-userland/electron-builder/commit/ef61dd5f47ab0b203e76c506394bf4bc1ee9bf00) [@mmaietta](https://github.com/mmaietta)_
- Fix: resolve ENOENT on electron zip extraction in Windows Docker _[`#9891`](https://github.com/electron-userland/electron-builder/pull/9891) [`319535a`](https://github.com/electron-userland/electron-builder/commit/319535ada44839149539593f1b1138dc2c5eb2c5) [@mmaietta](https://github.com/mmaietta)_
- Chore(test): generate ephemeral self-signed macOS code-signing for CI tests _[`#9896`](https://github.com/electron-userland/electron-builder/pull/9896) [`6cdd01d`](https://github.com/electron-userland/electron-builder/commit/6cdd01d4c73eccc18a481c63c2531fd17e276238) [@mmaietta](https://github.com/mmaietta)_
- Chore: harden Windows Azure signing PowerShell invocation and add Windows signing migration notes _[`#9892`](https://github.com/electron-userland/electron-builder/pull/9892) [`6623f4e`](https://github.com/electron-userland/electron-builder/commit/6623f4e018b8f08840d99b70e809081f21706cbc) [@mmaietta](https://github.com/mmaietta)_
- Fix(pnpm-collector): bundle transitive deps of `link:` packages _[`#9875`](https://github.com/electron-userland/electron-builder/pull/9875) [`091ab71`](https://github.com/electron-userland/electron-builder/commit/091ab710fc842441e513c7fbb88e6a9c1e77cc77) [@mmaietta](https://github.com/mmaietta)_
- Fix: Resolves open CodeQL code-scanning alerts (8 of 14) by fixing two real ReDoS vulnerabilities and clearing path-injection taint _[`#9900`](https://github.com/electron-userland/electron-builder/pull/9900) [`c976bc4`](https://github.com/electron-userland/electron-builder/commit/c976bc42e166d388e5fc38f7bf4dd20c87464de5) [@mmaietta](https://github.com/mmaietta)_
- Fix: preserve symlinks in `zip` and `7z` archive targets on macOS and Linux via 7za `-snl` (Windows still dereferences). Restores pre-26.15 behavior after the bundled 7-Zip upgrade, which began dereferencing by default — corrupting macOS `.framework` bundles (codesign "bundle format is ambiguous", breaking Squirrel.Mac auto-update) and duplicating Linux symlink content. _[`#9902`](https://github.com/electron-userland/electron-builder/pull/9902) [`a6479f3`](https://github.com/electron-userland/electron-builder/commit/a6479f374ecfae5801b343357f286b263133f547) [@mmaietta](https://github.com/mmaietta)_
- Fix(snap): core24 now runs the app through a generated launcher script, so `executableArgs`/`forceX11` flags containing `=` or quotes build correctly, and the unused `chrome-sandbox` helper is removed automatically when launching with `--no-sandbox` _[`#9897`](https://github.com/electron-userland/electron-builder/pull/9897) [`75bb4c6`](https://github.com/electron-userland/electron-builder/commit/75bb4c6ee911219900d9a303a11c7f5cb3ad9ed0) [@mmaietta](https://github.com/mmaietta)_
- Fix: declare the missing `electron-publish` dependency on `electron-builder`, and switch type-checking to `nodenext` module resolution so the compiler models Node's real ESM loader _[`#9885`](https://github.com/electron-userland/electron-builder/pull/9885) [`96e47b5`](https://github.com/electron-userland/electron-builder/commit/96e47b5b89b76c719b1c06cfdd62a9a17376484e) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`ef61dd5`](https://github.com/electron-userland/electron-builder/commit/ef61dd5f47ab0b203e76c506394bf4bc1ee9bf00) [`594cfa1`](https://github.com/electron-userland/electron-builder/commit/594cfa1ded3ab4bcb46eac1720b9f9930ed1fbb5) [`96e47b5`](https://github.com/electron-userland/electron-builder/commit/96e47b5b89b76c719b1c06cfdd62a9a17376484e) [`4d4ba45`](https://github.com/electron-userland/electron-builder/commit/4d4ba45d334a0696df92fb71af8a4b168e7d491e)

</small>

- `builder-util@27.0.0-alpha.3`
- `electron-builder-squirrel-windows@27.0.0-alpha.3`
- `builder-util-runtime@10.0.0-alpha.2`
- `electron-publish@27.0.0-alpha.3`
- `dmg-builder@27.0.0-alpha.3`

</details>

## 27.0.0-alpha.2

### Patch Changes

- Fix: resolve runtime ESM/CJS interop for namespace imports of CJS-only packages (`sax`, `which`, `mime`) _[`#9884`](https://github.com/electron-userland/electron-builder/pull/9884) [`7674e60`](https://github.com/electron-userland/electron-builder/commit/7674e6092645df5c7ae0a31530446efe449cd3d6) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`7674e60`](https://github.com/electron-userland/electron-builder/commit/7674e6092645df5c7ae0a31530446efe449cd3d6)

</small>

- `builder-util-runtime@10.0.0-alpha.1`
- `electron-publish@27.0.0-alpha.2`
- `builder-util@27.0.0-alpha.2`
- `dmg-builder@27.0.0-alpha.2`
- `electron-builder-squirrel-windows@27.0.0-alpha.2`

</details>

## 27.0.0-alpha.1

### Patch Changes

- Fix: resolve `plist` and `chromium-pickle-js` imports. Add additional messaging to `migrate-schema` stdout _[`#9880`](https://github.com/electron-userland/electron-builder/pull/9880) [`b79c2b2`](https://github.com/electron-userland/electron-builder/commit/b79c2b2af3ac65f3d51da7b5045ad803d58565e0) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@27.0.0-alpha.1`
- `electron-builder-squirrel-windows@27.0.0-alpha.1`

</details>

## 27.0.0-alpha.0

### Major Changes

- Fix: disable implicit publishing by default _[`#9476`](https://github.com/electron-userland/electron-builder/pull/9476) [`5c9c503`](https://github.com/electron-userland/electron-builder/commit/5c9c503f912e6423a57ab5b89234dff9cf9133ed) [@biw](https://github.com/biw)_

  BREAKING CHANGE: Publishing no longer happens automatically based on CI environment, git tags, or npm lifecycle events. You must now explicitly request publishing using the `--publish` CLI flag (e.g., `--publish always`, `--publish onTag`) or by setting the `publish` option in your configuration.

  This addresses security and usability concerns where unexpected auto-publishing could accidentally expose secrets or publish unfinished work.

- Chore(refactor): consolidate ASAR config under `asar?: AsarOptions | false | null` (BREAKING) _[`#9878`](https://github.com/electron-userland/electron-builder/pull/9878) [`81f4ab5`](https://github.com/electron-userland/electron-builder/commit/81f4ab56ed21fee1f913f0cb88aa2ba8f05b77fd) [@mmaietta](https://github.com/mmaietta)_
- Chore(refactor): delete ProtonFramework, LibUiFramework, and binDownload.ts; consolidate all binary downloads into `downloadBuilderToolset`. _[`#9868`](https://github.com/electron-userland/electron-builder/pull/9868) [`f1f654e`](https://github.com/electron-userland/electron-builder/commit/f1f654ebe677db8b8933ec2eab25fcb19978c52f) [@mmaietta](https://github.com/mmaietta)_
- Feat(toolsets)!: introduce `ToolsetCustom` for user-supplied bundles; remove env-var toolset overrides; split toolset modules into single-purpose files; deprecate `PlatformPackager.info` _[`#9871`](https://github.com/electron-userland/electron-builder/pull/9871) [`02a8042`](https://github.com/electron-userland/electron-builder/commit/02a80426840cda286840f25d28f1ecfce99885db) [@mmaietta](https://github.com/mmaietta)_
- Chore(refactor): group native-module rebuild options under `nativeModules` sub-key (BREAKING) _[`#9872`](https://github.com/electron-userland/electron-builder/pull/9872) [`cd06931`](https://github.com/electron-userland/electron-builder/commit/cd06931c7c6a8b2a9d2e28ab16c3ea45cb2526b4) [@mmaietta](https://github.com/mmaietta)_
- Chore(refactor): remove deprecated `snap` config property and all remaining deprecated APIs. Hard-deletes 14 deprecated features accumulated across the codebase. No migration shims remain. (BREAKING) _[`#9873`](https://github.com/electron-userland/electron-builder/pull/9873) [`9d755c6`](https://github.com/electron-userland/electron-builder/commit/9d755c68f845d169c9b68963c9711d2e75b4800b) [@mmaietta](https://github.com/mmaietta)_
- Feat!: migrate to native ESM, require Node.js >=22.12.0, remove electron-compile _[`#9544`](https://github.com/electron-userland/electron-builder/pull/9544) [`a5121de`](https://github.com/electron-userland/electron-builder/commit/a5121de49582eaa8870d4c05e6ae55eff160a592) [@mmaietta](https://github.com/mmaietta)_

### Minor Changes

- Refactor(targets,vm,codeSign,electron,util): reorganize platform-specific files into subdirectories _[`#9870`](https://github.com/electron-userland/electron-builder/pull/9870) [`62ae0b9`](https://github.com/electron-userland/electron-builder/commit/62ae0b9d7f6da34ac8811da241a8181d7661c88e) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore: Code quality modernization: adopt native Node.js APIs and modern TypeScript patterns across the codebase. _[`#9867`](https://github.com/electron-userland/electron-builder/pull/9867) [`f8feadb`](https://github.com/electron-userland/electron-builder/commit/f8feadb0c39934565197d69248274fd62173a94e) [@mmaietta](https://github.com/mmaietta)_
- Chore(refactor): Extract `validateShellEmbeddable` to `builder-util/envUtil`; consolidate all boolean env-var flags into `flags.ts`. _[`#9869`](https://github.com/electron-userland/electron-builder/pull/9869) [`e59504d`](https://github.com/electron-userland/electron-builder/commit/e59504d122c245c08f70218badce057655c1c022) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`f8feadb`](https://github.com/electron-userland/electron-builder/commit/f8feadb0c39934565197d69248274fd62173a94e) [`f1f654e`](https://github.com/electron-userland/electron-builder/commit/f1f654ebe677db8b8933ec2eab25fcb19978c52f) [`e59504d`](https://github.com/electron-userland/electron-builder/commit/e59504d122c245c08f70218badce057655c1c022) [`02a8042`](https://github.com/electron-userland/electron-builder/commit/02a80426840cda286840f25d28f1ecfce99885db) [`9d755c6`](https://github.com/electron-userland/electron-builder/commit/9d755c68f845d169c9b68963c9711d2e75b4800b) [`a5121de`](https://github.com/electron-userland/electron-builder/commit/a5121de49582eaa8870d4c05e6ae55eff160a592)

</small>

- `builder-util@27.0.0-alpha.0`
- `builder-util-runtime@10.0.0-alpha.0`
- `electron-builder-squirrel-windows@27.0.0-alpha.0`
- `electron-publish@27.0.0-alpha.0`
- `dmg-builder@27.0.0-alpha.0`

</details>

## 26.15.3

### Patch Changes

- Fix(download): persist toolset archives in a predictable cache path so repeated builds and offline environments skip the @electron/get network round-trip _[`#9861`](https://github.com/electron-userland/electron-builder/pull/9861) [`9097daf`](https://github.com/electron-userland/electron-builder/commit/9097daff78f7f9450dc7e06f6e7eea94ed1394aa) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`818a89f`](https://github.com/electron-userland/electron-builder/commit/818a89f4c3087ed53498d781bf0bb1ca4807d03d) [`35bfdeb`](https://github.com/electron-userland/electron-builder/commit/35bfdebe47f412c3bf14bc5d1b9d833bfa1ec7d4)

</small>

- `electron-publish@26.15.3`
- `builder-util@26.15.3`
- `dmg-builder@26.15.3`
- `electron-builder-squirrel-windows@26.15.3`

</details>

## 26.15.2

### Patch Changes

- Fix(mac): use native `zip` for macOS zip target to preserve `.framework` symlinks and fix Squirrel.Mac auto-update validation _[`#9847`](https://github.com/electron-userland/electron-builder/pull/9847) [`e25f967`](https://github.com/electron-userland/electron-builder/commit/e25f9674d594524c2d0348c8fae456527391c9ca) [@mmaietta](https://github.com/mmaietta)_
- Fix(icons): replace png2icons with wasm-vips Lanczos3 resampling for high-quality icon conversion _[`#9851`](https://github.com/electron-userland/electron-builder/pull/9851) [`f5ae163`](https://github.com/electron-userland/electron-builder/commit/f5ae1632a7d30db34660786c81d39fca773e9467) [@mmaietta](https://github.com/mmaietta)_
- Fix: retry package install on transient network errors _[`#9850`](https://github.com/electron-userland/electron-builder/pull/9850) [`3951024`](https://github.com/electron-userland/electron-builder/commit/3951024641788af4a18f407074106b2a4196fc1f) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.15.2`
- `electron-builder-squirrel-windows@26.15.2`

</details>

## 26.15.1

### Patch Changes

- Chore: `ci:validate` lint fixes, `ci:test:fetch-cache` simplification, and code cleanup _[`#9840`](https://github.com/electron-userland/electron-builder/pull/9840) [`588ff48`](https://github.com/electron-userland/electron-builder/commit/588ff4854e9c0efa13539fed14b2711a708c8c7a) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): unpin and update `@electron/rebuild` package to latest `^4.0.4` _[`#9845`](https://github.com/electron-userland/electron-builder/pull/9845) [`db5d2f4`](https://github.com/electron-userland/electron-builder/commit/db5d2f4bfecf43dfb9f784f07f96666404487ba7) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 3 dependencies</summary>

<small>

[`588ff48`](https://github.com/electron-userland/electron-builder/commit/588ff4854e9c0efa13539fed14b2711a708c8c7a)

</small>

- `electron-publish@26.15.1`
- `dmg-builder@26.15.1`
- `electron-builder-squirrel-windows@26.15.1`

</details>

## 26.15.0

### Minor Changes

- Feat(linux): add `linux.syncDesktopName` opt-in flag to align installed `.desktop` filename with `desktopName` and `StartupWMClass`; will become default in v27 _[`#9832`](https://github.com/electron-userland/electron-builder/pull/9832) [`8096732`](https://github.com/electron-userland/electron-builder/commit/8096732d7270ab8f20694a9a2f3821c95c0ea153) [@mmaietta](https://github.com/mmaietta)_
- Fix(node-module-collector): invoke package managers via PowerShell `-EncodedCommand` on Windows to eliminate shell injection vectors and the Node `DEP0190` deprecation warning _[`#9827`](https://github.com/electron-userland/electron-builder/pull/9827) [`3e3ea31`](https://github.com/electron-userland/electron-builder/commit/3e3ea319002effd7b651851490ca0a4e6bfda27d) [@mmaietta](https://github.com/mmaietta)_
- Chore: replace app-builder-bin `node-dep-tree` and `rebuild-node-modules` with pure-TS equivalents; `nativeRebuilder: "legacy"` now routes to `@electron/rebuild` sequential mode _[`#9828`](https://github.com/electron-userland/electron-builder/pull/9828) [`198c10c`](https://github.com/electron-userland/electron-builder/commit/198c10c9693d1244bac80cb11af6b75ad363e5a0) [@mmaietta](https://github.com/mmaietta)_
- Chore: replace app-builder-bin `proton-native` command with pure-TS equivalents; Node.js and LaunchUI binaries are now downloaded via `downloadBuilderToolset`; `config.launchUiVersion` string is now respected _[`#9829`](https://github.com/electron-userland/electron-builder/pull/9829) [`01b8ba9`](https://github.com/electron-userland/electron-builder/commit/01b8ba979d1db44543e18d07b4ad94953deb10ea) [@mmaietta](https://github.com/mmaietta)_
- Chore: replace app-builder-bin `snap` and `wine` commands with pure-TS equivalents; `executeAppBuilder` and `app-builder-bin` package fully removed from codebase; snap templates now downloaded via `downloadBuilderToolset` with pinned checksums; Wine is downloaded automatically on macOS (legacy 4.0.1 bundle by default, Wine 11 bundle available via `toolsets.wine: "1.0.1"`); on Linux with legacy config and when `USE_SYSTEM_WINE=true`, system wine is used instead _[`#9829`](https://github.com/electron-userland/electron-builder/pull/9829) [`01b8ba9`](https://github.com/electron-userland/electron-builder/commit/01b8ba979d1db44543e18d07b4ad94953deb10ea) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix(mac): skip signing when no certificate found; warn on ad-hoc + hardenedRuntime _[`#9822`](https://github.com/electron-userland/electron-builder/pull/9822) [`8f0621b`](https://github.com/electron-userland/electron-builder/commit/8f0621ba9d5e8445e538fa0f6869ff0a4c8d19cb) [@mmaietta](https://github.com/mmaietta)_
- Fix(mac/pkg): explicitly pass `--version` to pkgbuild _[`#9835`](https://github.com/electron-userland/electron-builder/pull/9835) [`2fb4078`](https://github.com/electron-userland/electron-builder/commit/2fb4078a7aabd1524121d933f41c7183c1eb8d45) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`198c10c`](https://github.com/electron-userland/electron-builder/commit/198c10c9693d1244bac80cb11af6b75ad363e5a0) [`01b8ba9`](https://github.com/electron-userland/electron-builder/commit/01b8ba979d1db44543e18d07b4ad94953deb10ea) [`22a7532`](https://github.com/electron-userland/electron-builder/commit/22a7532bd01b9fb42cff7c58d599c7ad683569fe)

</small>

- `builder-util-runtime@9.7.0`
- `builder-util@26.15.0`
- `electron-publish@26.15.0`
- `dmg-builder@26.15.0`
- `electron-builder-squirrel-windows@26.15.0`

</details>

## 26.14.0

### Minor Changes

- Feat: migrate blockmap and icon commands from app-builder-bin to pure TypeScript _[`#9800`](https://github.com/electron-userland/electron-builder/pull/9800) [`7a71b01`](https://github.com/electron-userland/electron-builder/commit/7a71b0136183b07e78ed6c1185c459673a77a4eb) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix(pnpm): properly resolve nested dependencies when `nodeLinker: hoisted` _[`#9811`](https://github.com/electron-userland/electron-builder/pull/9811) [`2be34d2`](https://github.com/electron-userland/electron-builder/commit/2be34d2b9b3903ecd616e7d098793961ebc6ee94) [@mmaietta](https://github.com/mmaietta)_
- Fix(dynamic-import): use CJS resolver to reliably resolve package subpaths in pnpm projects _[`#9817`](https://github.com/electron-userland/electron-builder/pull/9817) [`370bd75`](https://github.com/electron-userland/electron-builder/commit/370bd754365ed082fdd0a2bd46ae85b8e26ef87c) [@mmaietta](https://github.com/mmaietta)_
- Fix(builder-util): add timeout to `spawnAndWriteWithOutput` _[`#9820`](https://github.com/electron-userland/electron-builder/pull/9820) [`0e67339`](https://github.com/electron-userland/electron-builder/commit/0e67339e0177e4bacf57845356d27020918803b3) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`f0e33f0`](https://github.com/electron-userland/electron-builder/commit/f0e33f08c46058bb9011337af1706c507d2dd733) [`0e67339`](https://github.com/electron-userland/electron-builder/commit/0e67339e0177e4bacf57845356d27020918803b3)

</small>

- `dmg-builder@26.14.0`
- `builder-util@26.14.0`
- `electron-builder-squirrel-windows@26.14.0`
- `electron-publish@26.14.0`

</details>

## 26.13.1

### Patch Changes

- Fix: correct `update-alternatives --remove` path and unload AppArmor profile on removal _[`#9801`](https://github.com/electron-userland/electron-builder/pull/9801) [`b5a1ac1`](https://github.com/electron-userland/electron-builder/commit/b5a1ac1a74b854931d45ac6d4eed15f876a496d3) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): restore `getToolPath()` on `WindowsSignToolManager` and improve public API _[`#9806`](https://github.com/electron-userland/electron-builder/pull/9806) [`fd9fcb1`](https://github.com/electron-userland/electron-builder/commit/fd9fcb11e81a42b4b018d6f7a2b16a89697a2ba2) [@mmaietta](https://github.com/mmaietta)_
- Fix(node-module-collector): suppress expected `npm list` stderr from user-visible warnings when collecting dependencies for Yarn projects using resolutions _[`#9810`](https://github.com/electron-userland/electron-builder/pull/9810) [`478ade4`](https://github.com/electron-userland/electron-builder/commit/478ade400294af2980fca9c2eb47e9e47457943c) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): log actionable hint when signAndEditExecutable is false so users know to use signExecutable: false to preserve icon and metadata _[`#9807`](https://github.com/electron-userland/electron-builder/pull/9807) [`e4cd2ac`](https://github.com/electron-userland/electron-builder/commit/e4cd2ac4590c87e114444ab17f4bcead7f82ee2d) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis): validate makensis stderr and installer file size after build to catch truncated output caused by low disk space _[`#9802`](https://github.com/electron-userland/electron-builder/pull/9802) [`cf2ec41`](https://github.com/electron-userland/electron-builder/commit/cf2ec4176a51a73856f05e271313a5e2ce2aaf7e) [@mmaietta](https://github.com/mmaietta)_
- Fix(traversal): accept transitive dependencies resolved outside their declared range by package manager overrides _[`#9804`](https://github.com/electron-userland/electron-builder/pull/9804) [`c142e0f`](https://github.com/electron-userland/electron-builder/commit/c142e0f4c1f61e8800093023d30091af0674bb8a) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): replace unmaintained @develar/schema-utils with a self-contained ajv@8 validator _[`#9803`](https://github.com/electron-userland/electron-builder/pull/9803) [`964ff9a`](https://github.com/electron-userland/electron-builder/commit/964ff9a3d5d5cb5850de3f450563b52c34aaae46) [@mmaietta](https://github.com/mmaietta)_
- Chore: add comment re: non-existent swiftshader directory in newer electron versions _[`#9781`](https://github.com/electron-userland/electron-builder/pull/9781) [`bb8cb67`](https://github.com/electron-userland/electron-builder/commit/bb8cb672dfeb69f22a23ba43eaa636fe9f7d3121) [@Lemonexe](https://github.com/Lemonexe)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.13.1`
- `electron-builder-squirrel-windows@26.13.1`

</details>

## 26.13.0

### Minor Changes

- Feat: migrate app-builder-bin functions to pure JS (`certificate-info`, `ksuid`, `get-bucket-location`, `publish-s3`) _[`#9733`](https://github.com/electron-userland/electron-builder/pull/9733) [`1bc92ff`](https://github.com/electron-userland/electron-builder/commit/1bc92ff4b21003536dfe161fb679b6a76713cd38) [@mmaietta](https://github.com/mmaietta)_
- Fix(dmg): add support for APFS filesystem for dmg builds _[`#9616`](https://github.com/electron-userland/electron-builder/pull/9616) [`6982866`](https://github.com/electron-userland/electron-builder/commit/69828666afaa333001b7ba6fcdda23a2a8878885) [@RobbieMinderhoud](https://github.com/RobbieMinderhoud)_
- Feat: add `disableAsarIntegrity` config option to skip ASAR integrity computation _[`#9786`](https://github.com/electron-userland/electron-builder/pull/9786) [`3a6c0b1`](https://github.com/electron-userland/electron-builder/commit/3a6c0b18fbd223e94bdb9651ef1c7a66b823cdfd) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix(appimage): fully migrate from app-builder-bin AppImage implementation to leverage JS-only approach _[`#9797`](https://github.com/electron-userland/electron-builder/pull/9797) [`98174e1`](https://github.com/electron-userland/electron-builder/commit/98174e147836c178034b237eb125c5cabe4fc253) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis-web): `appPackageUrl`: stop appending arch macro to paths with explicit URLs _[`#9655`](https://github.com/electron-userland/electron-builder/pull/9655) [`73bb547`](https://github.com/electron-userland/electron-builder/commit/73bb547b8dfc5efb40e1df734fa2f92c070552b4) [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)_
- Fix(nsis): replace partial-match process detection with exact findstr /B match to stop false-positive "app cannot be closed" dialogs when a sibling process name contains the app name _[`#9784`](https://github.com/electron-userland/electron-builder/pull/9784) [`dd6d704`](https://github.com/electron-userland/electron-builder/commit/dd6d704ea5fc268fd60aa29861ac389fa1414969) [@mmaietta](https://github.com/mmaietta)_
- Fix: Use `desktopName` from `package.json` for `StartupWMClass` in Linux desktop entries _[`#9574`](https://github.com/electron-userland/electron-builder/pull/9574) [`fa2285c`](https://github.com/electron-userland/electron-builder/commit/fa2285cc563a7f068c93bc5b1b8e5d68fb6d1668) [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)_
- Chore: prepare upgrade pathway for updating to latest `electron/____` npm packages that are ESM-only _[`#9792`](https://github.com/electron-userland/electron-builder/pull/9792) [`571d22b`](https://github.com/electron-userland/electron-builder/commit/571d22bd38fd8719aa4d3eb429ccf5598753a220) [@mmaietta](https://github.com/mmaietta)_
- Chore: stabilize flaky CI tests (electron zip ENOENT, 5xx retries, snap timeouts) _[`#9795`](https://github.com/electron-userland/electron-builder/pull/9795) [`59efef1`](https://github.com/electron-userland/electron-builder/commit/59efef1a8b81ed1ead4e8004043726d2b49cf81f) [@mmaietta](https://github.com/mmaietta)_
- Chore: Serialize concurrent downloads of the same artifact across vitest workers to prevent `@electron/get`'s non-atomic `putFileInCache` (remove + move) from racing with a concurrent reader. _[`#9798`](https://github.com/electron-userland/electron-builder/pull/9798) [`f3c4d88`](https://github.com/electron-userland/electron-builder/commit/f3c4d8810137f1beae592524019882cf97067f07) [@mmaietta](https://github.com/mmaietta)_
- Fix(appimage): bundle FUSE2 runtime libraries for x64/ia32, matching Go implementation _[`#9799`](https://github.com/electron-userland/electron-builder/pull/9799) [`4e97804`](https://github.com/electron-userland/electron-builder/commit/4e9780454618518f1d532a1479a751368a5f7fe7) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`1bc92ff`](https://github.com/electron-userland/electron-builder/commit/1bc92ff4b21003536dfe161fb679b6a76713cd38) [`6982866`](https://github.com/electron-userland/electron-builder/commit/69828666afaa333001b7ba6fcdda23a2a8878885) [`59efef1`](https://github.com/electron-userland/electron-builder/commit/59efef1a8b81ed1ead4e8004043726d2b49cf81f)

</small>

- `builder-util@26.13.0`
- `electron-publish@26.13.0`
- `dmg-builder@26.13.0`
- `builder-util-runtime@9.6.3`
- `electron-builder-squirrel-windows@26.13.0`

</details>

## 26.12.1

### Patch Changes

- Fix: harden generated-file output, argument construction, and download validation _[`#9778`](https://github.com/electron-userland/electron-builder/pull/9778) [`d6a5aee`](https://github.com/electron-userland/electron-builder/commit/d6a5aee821138449dc0c082606da6a1bf5ba0798) [@mmaietta](https://github.com/mmaietta)_
- Fix: `nsisEscapeString` incorrectly converting INSTDIR runtime var to double-$$ _[`#9788`](https://github.com/electron-userland/electron-builder/pull/9788) [`3f4f773`](https://github.com/electron-userland/electron-builder/commit/3f4f773970db92d8fbac31cbc90dfaa0cd08d2f1) [@mmaietta](https://github.com/mmaietta)_
- Fix: properly parse and pass through `mas` configs to overwrite `mac` config when target is `mas` or `mas-dev` _[`#9567`](https://github.com/electron-userland/electron-builder/pull/9567) [`2c4cfa4`](https://github.com/electron-userland/electron-builder/commit/2c4cfa405303fe67008cce2d95a2645014e8e8e2) [@mmaietta](https://github.com/mmaietta)_
- Fix(codeql): resolving GH CodeQL alerts _[`#9783`](https://github.com/electron-userland/electron-builder/pull/9783) [`4866737`](https://github.com/electron-userland/electron-builder/commit/4866737e4fe1f0cca210d318b9ce440f8e978a63) [@mmaietta](https://github.com/mmaietta)_
- Chore: provide better error messaging when electron version in devDependencies or electronVersion property are not pinned _[`#9785`](https://github.com/electron-userland/electron-builder/pull/9785) [`f9ecb3c`](https://github.com/electron-userland/electron-builder/commit/f9ecb3c3f985ec999c3c8ba07e6054b0611284b6) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`d6a5aee`](https://github.com/electron-userland/electron-builder/commit/d6a5aee821138449dc0c082606da6a1bf5ba0798) [`4866737`](https://github.com/electron-userland/electron-builder/commit/4866737e4fe1f0cca210d318b9ce440f8e978a63)

</small>

- `builder-util-runtime@9.6.2`
- `builder-util@26.12.1`
- `dmg-builder@26.12.1`
- `electron-builder-squirrel-windows@26.12.1`
- `electron-publish@26.12.1`

</details>

## 26.12.0

### Minor Changes

- Feat(linux): replace legacy `linux-tools-mac` toolset with v1.0.0 for macOS deb/tar builds for packaging or extracting Linux archives _[`#9767`](https://github.com/electron-userland/electron-builder/pull/9767) [`9a31b4e`](https://github.com/electron-userland/electron-builder/commit/9a31b4eac3155a9eea9bca9593fd616aa1098b73) [@mmaietta](https://github.com/mmaietta)_
- Feat: adding support for core24 snapcraft and refactoring support to a new config property `snapcraft` to maintain backward compatibility _[`#9517`](https://github.com/electron-userland/electron-builder/pull/9517) [`059fffd`](https://github.com/electron-userland/electron-builder/commit/059fffd5b9aabd72e9a8b592b9b7cef4a9e063ef) [@mmaietta](https://github.com/mmaietta)_
- Feat(nsis): adding `nsis` toolset configuration for makensis _[`#9768`](https://github.com/electron-userland/electron-builder/pull/9768) [`2181fd0`](https://github.com/electron-userland/electron-builder/commit/2181fd02850101002fd82e463b9e0ed93d44fc7b) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix: avoid system path on windows for cache when user is `system` OR path is `system32` _[`#9776`](https://github.com/electron-userland/electron-builder/pull/9776) [`ab6ada8`](https://github.com/electron-userland/electron-builder/commit/ab6ada8dc2ca375687a8e89fd367b34e4f7a62e5) [@mmaietta](https://github.com/mmaietta)_
- Fix: add toolset lockfile for operations that leverage system utils that don't support parallelism (e.g. hdiutil, WiX, etc.) _[`#9761`](https://github.com/electron-userland/electron-builder/pull/9761) [`7955d66`](https://github.com/electron-userland/electron-builder/commit/7955d66682ac5c6c7e74d7c33221d033241294c1) [@mmaietta](https://github.com/mmaietta)_
- Fix(node-module-collector): emit warn-level log for missing platform-specific optional packages with actionable suggestion to add them to optionalDependencies _[`#9777`](https://github.com/electron-userland/electron-builder/pull/9777) [`a4ece30`](https://github.com/electron-userland/electron-builder/commit/a4ece30c0e2b32b154503979b303c46b2ba9a5ab) [@mmaietta](https://github.com/mmaietta)_
- Chore: adding additional validations to downloads and child processes _[`#9762`](https://github.com/electron-userland/electron-builder/pull/9762) [`bfd1c1b`](https://github.com/electron-userland/electron-builder/commit/bfd1c1bb23b985b3fc44bcb4bb028fa0496d4638) [@mmaietta](https://github.com/mmaietta)_
- Chore: increase timeout and retries on toolset lockfiles _[`#9780`](https://github.com/electron-userland/electron-builder/pull/9780) [`0fd0f4f`](https://github.com/electron-userland/electron-builder/commit/0fd0f4f648d732f177354e8bff35efdebd64f62c) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis): safely copy UserProgramFiles path _[`#9769`](https://github.com/electron-userland/electron-builder/pull/9769) [`a356198`](https://github.com/electron-userland/electron-builder/commit/a356198ec7c54c7795659342bff36d9a5162cd93) [@adamgauthier](https://github.com/adamgauthier)_
- Fix(mac): `electronLanguages` option is not correctly applied for Mac platform _[`#9779`](https://github.com/electron-userland/electron-builder/pull/9779) [`5b83914`](https://github.com/electron-userland/electron-builder/commit/5b839143bb44819609218acfe79c2dd1ea48e662) [@mmaietta](https://github.com/mmaietta)_
- Fix: make update info have a deterministic ordering of files _[`#9758`](https://github.com/electron-userland/electron-builder/pull/9758) [`5dbba8c`](https://github.com/electron-userland/electron-builder/commit/5dbba8c4aa7becc357f9b5439c55641aedf2e18b) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): update dependency minimatch to v10.2.5 [security] _[`#9601`](https://github.com/electron-userland/electron-builder/pull/9601) [`65ff591`](https://github.com/electron-userland/electron-builder/commit/65ff5915655a3ec1320815c0bf354301d51735c6) [@renovate](https://github.com/apps/renovate)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`059fffd`](https://github.com/electron-userland/electron-builder/commit/059fffd5b9aabd72e9a8b592b9b7cef4a9e063ef) [`7955d66`](https://github.com/electron-userland/electron-builder/commit/7955d66682ac5c6c7e74d7c33221d033241294c1) [`bfd1c1b`](https://github.com/electron-userland/electron-builder/commit/bfd1c1bb23b985b3fc44bcb4bb028fa0496d4638) [`2181fd0`](https://github.com/electron-userland/electron-builder/commit/2181fd02850101002fd82e463b9e0ed93d44fc7b)

</small>

- `builder-util@26.12.0`
- `electron-publish@26.12.0`
- `electron-builder-squirrel-windows@26.12.0`
- `dmg-builder@26.12.0`

</details>

## 26.11.1

### Patch Changes

- Fix: wrap any collector path in a .bat on Windows if path has a space in it _[`#9759`](https://github.com/electron-userland/electron-builder/pull/9759) [`139ac27`](https://github.com/electron-userland/electron-builder/commit/139ac274e840ed53281807d6cc7c57fd31e91809) [@mmaietta](https://github.com/mmaietta)_
- Fix: force `electron/get`'s internal `got` downloader to respect http(s) proxies _[`#9754`](https://github.com/electron-userland/electron-builder/pull/9754) [`b8c6a15`](https://github.com/electron-userland/electron-builder/commit/b8c6a1545b61d3c285f28d39100e9c7ff4e4192f) [@mmaietta](https://github.com/mmaietta)_
- Fix: always pass through resolved artifact url to `electron/get` to avoid env var overrides _[`#9755`](https://github.com/electron-userland/electron-builder/pull/9755) [`35c2c7a`](https://github.com/electron-userland/electron-builder/commit/35c2c7aad9b97e227b4d3dfba3762550d8a32e1f) [@mmaietta](https://github.com/mmaietta)_
- Fix: allow mac entitlement files to be linked from outside the workspace _[`#9756`](https://github.com/electron-userland/electron-builder/pull/9756) [`e22295f`](https://github.com/electron-userland/electron-builder/commit/e22295f74f0e6e1059a13ee87b63f44955e0d95f) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`b8c6a15`](https://github.com/electron-userland/electron-builder/commit/b8c6a1545b61d3c285f28d39100e9c7ff4e4192f)

</small>

- `builder-util@26.11.1`
- `dmg-builder@26.11.1`
- `electron-builder-squirrel-windows@26.11.1`
- `electron-publish@26.11.1`

</details>

## 26.11.0

### Minor Changes

- Feat: migrate to `resedit` npm package from `app-builder-bin`'s usage of `rcedit.exe` _[`#9717`](https://github.com/electron-userland/electron-builder/pull/9717) [`403706b`](https://github.com/electron-userland/electron-builder/commit/403706be7efd887ce3f2fb4d86c854b733262dff) [@mmaietta](https://github.com/mmaietta)_
- Feat: add CLI action to clear the electron-builder default cache directory (env var override intentionally ignored for security) _[`#9739`](https://github.com/electron-userland/electron-builder/pull/9739) [`0361243`](https://github.com/electron-userland/electron-builder/commit/0361243edcef6807ae81f18ae7e083c796dcab94) [@mmaietta](https://github.com/mmaietta)_
- Feat(win): adding config property to allow disabling signing without disabling editing the executable _[`#9708`](https://github.com/electron-userland/electron-builder/pull/9708) [`3199d18`](https://github.com/electron-userland/electron-builder/commit/3199d186678cc26917b47e7ef39c7ca10ab3a89a) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore(docs): adding more tsdoc to target configuration \_\_\_\_Options _[`#9741`](https://github.com/electron-userland/electron-builder/pull/9741) [`02ca7cf`](https://github.com/electron-userland/electron-builder/commit/02ca7cf360c16f460008f9c5dc15f38e1ae88e2b) [@mmaietta](https://github.com/mmaietta)_
- Chore(docs): documentation updates and docusaurus migration _[`#9744`](https://github.com/electron-userland/electron-builder/pull/9744) [`d846315`](https://github.com/electron-userland/electron-builder/commit/d84631587d816a1aa0bff57680bab0f865d7a84f) [@mmaietta](https://github.com/mmaietta)_
- Fix: add cache corruption/extraction detection to prevent malformed 7z extractions _[`#9735`](https://github.com/electron-userland/electron-builder/pull/9735) [`3d2f660`](https://github.com/electron-userland/electron-builder/commit/3d2f66032675540a6ec3699496b02ba5d70214ed) [@mmaietta](https://github.com/mmaietta)_
- Chore: add more validations, incl. compression levels, vendor toolsets, and invalid configs _[`#9724`](https://github.com/electron-userland/electron-builder/pull/9724) [`d7a341d`](https://github.com/electron-userland/electron-builder/commit/d7a341dc5b8d4545ab861d7a49cbd313ec4b72a4) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): recover signing queue after transient errors _[`#9657`](https://github.com/electron-userland/electron-builder/pull/9657) [`65e5318`](https://github.com/electron-userland/electron-builder/commit/65e5318c50eeefa41b61415a0917e26709bb602a) [@davidebaraldo](https://github.com/davidebaraldo)_
- Fix: prevent double progress bar from displaying _[`#9743`](https://github.com/electron-userland/electron-builder/pull/9743) [`2583fd1`](https://github.com/electron-userland/electron-builder/commit/2583fd17b1ef6d752b00df7302294dc13d3dfb9d) [@mmaietta](https://github.com/mmaietta)_
- Fix(appimage): fix compression mapping and add per-target squashfs algorithm overrides _[`#9730`](https://github.com/electron-userland/electron-builder/pull/9730) [`8a98647`](https://github.com/electron-userland/electron-builder/commit/8a98647f79c19fff7e7f5347d0a1ff80db18520e) [@mmaietta](https://github.com/mmaietta)_
- Fix(mac): correctly copy `extraFiles` to `productFilename` `.app` instead of `Electron.app` _[`#9729`](https://github.com/electron-userland/electron-builder/pull/9729) [`6d3798e`](https://github.com/electron-userland/electron-builder/commit/6d3798e59b2c7149d5127ac61ec4a216c33b2bc1) [@mmaietta](https://github.com/mmaietta)_
- Perf(pnpm): memoize package resolution and skip downward search in flat virtual store. _[`#9732`](https://github.com/electron-userland/electron-builder/pull/9732) [`a2fc793`](https://github.com/electron-userland/electron-builder/commit/a2fc7932b6955744a394e24b5da5c1ce03e68067) [@IAmJSD](https://github.com/IAmJSD)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`d846315`](https://github.com/electron-userland/electron-builder/commit/d84631587d816a1aa0bff57680bab0f865d7a84f) [`d7a341d`](https://github.com/electron-userland/electron-builder/commit/d7a341dc5b8d4545ab861d7a49cbd313ec4b72a4) [`0a46eb1`](https://github.com/electron-userland/electron-builder/commit/0a46eb1869fa8d77b2f7e8bf47376d60e7d640b2) [`2583fd1`](https://github.com/electron-userland/electron-builder/commit/2583fd17b1ef6d752b00df7302294dc13d3dfb9d) [`56d8331`](https://github.com/electron-userland/electron-builder/commit/56d83314596803e4c3973b3c2a4eb2b838eb0edf) [`8a98647`](https://github.com/electron-userland/electron-builder/commit/8a98647f79c19fff7e7f5347d0a1ff80db18520e) [`26ce28c`](https://github.com/electron-userland/electron-builder/commit/26ce28c79ef42a7f80a91e9a68eba22dc4ca8150)

</small>

- `builder-util-runtime@9.6.1`
- `builder-util@26.11.0`
- `dmg-builder@26.11.0`
- `electron-builder-squirrel-windows@26.11.0`
- `electron-publish@26.11.0`

</details>

## 26.10.0

### Minor Changes

- Feat: migrate `electronDownload` to use `electron/get` official package. provides much better support for mirrors _[`#8827`](https://github.com/electron-userland/electron-builder/pull/8827) [`c82bec1`](https://github.com/electron-userland/electron-builder/commit/c82bec161d07b1df8adc5cd80a495c4ff0829373) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore: swap app-builder-bin binDownload logic for @electron/get implementation _[`#9718`](https://github.com/electron-userland/electron-builder/pull/9718) [`b5cef28`](https://github.com/electron-userland/electron-builder/commit/b5cef28776f6f26408135d2821185a3ff1785553) [@mmaietta](https://github.com/mmaietta)_
- Fix(appimage): add unit tests for applauncher and util, validate env vars, and skip unexpected mime types _[`#9723`](https://github.com/electron-userland/electron-builder/pull/9723) [`bd35730`](https://github.com/electron-userland/electron-builder/commit/bd3573018f01d24e4da86e060f1201964a6d3ada) [@mmaietta](https://github.com/mmaietta)_
- Chore: adding hardening to resolving scripts to be within the workspace directory, utilize deepAssign helper utility, and escape command used within node module collector _[`#9712`](https://github.com/electron-userland/electron-builder/pull/9712) [`b13aa95`](https://github.com/electron-userland/electron-builder/commit/b13aa953eafa03923474217c451e2799be33d33a) [@mmaietta](https://github.com/mmaietta)_
- Fix: add support for pnpm v11 _[`#9720`](https://github.com/electron-userland/electron-builder/pull/9720) [`7751ace`](https://github.com/electron-userland/electron-builder/commit/7751acea613f1a85d1585edabd7a77bb0699af78) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`5be28a6`](https://github.com/electron-userland/electron-builder/commit/5be28a61de2aa1f344651a506044b2e897832660) [`b5cef28`](https://github.com/electron-userland/electron-builder/commit/b5cef28776f6f26408135d2821185a3ff1785553) [`c82bec1`](https://github.com/electron-userland/electron-builder/commit/c82bec161d07b1df8adc5cd80a495c4ff0829373)

</small>

- `builder-util@26.10.0`
- `electron-builder-squirrel-windows@26.10.0`
- `dmg-builder@26.10.0`
- `electron-publish@26.10.0`

</details>

## 26.9.1

### Patch Changes

- Fix: include workspaceRoot when checking for installed dependencies in installOrRebuild to prevent infinite npm install recursion when install-app-deps runs from a workspace member's postinstall in npm workspaces _[`#9692`](https://github.com/electron-userland/electron-builder/pull/9692) [`a821ae8`](https://github.com/electron-userland/electron-builder/commit/a821ae8bff54aff563c39414e1134dfad862814a) [@beyondkmp](https://github.com/beyondkmp)_
- Fix: bundling source files when using extraMetadata.name in Yarn Berry _[`#9683`](https://github.com/electron-userland/electron-builder/pull/9683) [`9bc2626`](https://github.com/electron-userland/electron-builder/commit/9bc26260e1e1b314325227fac7c58ac6085d1fe0) [@DCzajkowski](https://github.com/DCzajkowski)_
- Fix Windows node module collection failure when spaces are in package manager executable's path _[`#9695`](https://github.com/electron-userland/electron-builder/pull/9695) [`9967672`](https://github.com/electron-userland/electron-builder/commit/99676722552714a97c2285b170230ef941d411c0) [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)_
- Fix: properly resolve package `version --> path` within pnpm virtual store _[`#9698`](https://github.com/electron-userland/electron-builder/pull/9698) [`fb92196`](https://github.com/electron-userland/electron-builder/commit/fb921963168cf654e05e5230b2ca1280a326667c) [@mmaietta](https://github.com/mmaietta)_
- Fix(nsis): removing windows azure trusted signing preflight checks since TrustedSigning module has its own logging _[`#9687`](https://github.com/electron-userland/electron-builder/pull/9687) [`a4f2d98`](https://github.com/electron-userland/electron-builder/commit/a4f2d98a64087a0fc822e574d033b7770697b09e) [@mmaietta](https://github.com/mmaietta)_
- Fix: convert file path via vm.toVmFile() in windowsSignAzureManager _[`#9676`](https://github.com/electron-userland/electron-builder/pull/9676) [`5c945b2`](https://github.com/electron-userland/electron-builder/commit/5c945b21f775b8dead1d5afb508517c43c31ef6e) [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.9.1`
- `electron-builder-squirrel-windows@26.9.1`

</details>

## 26.9.0

### Minor Changes

- Feat: If necessary, start with --no-sandbox _[`#9590`](https://github.com/electron-userland/electron-builder/pull/9590) [`ed422f3`](https://github.com/electron-userland/electron-builder/commit/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea) [@sabonerune](https://github.com/sabonerune)_
- Feat(nsis): detect windows version and exclude win 7 compatibility logic when not needed _[`#9564`](https://github.com/electron-userland/electron-builder/pull/9564) [`13d8535`](https://github.com/electron-userland/electron-builder/commit/13d85355b6d37bd82d5153d260ba11de71323875) [@JPCrounse](https://github.com/JPCrounse)_
- Feat: pass release notes to GitHub/GitLab release body via `releaseBody` and `releaseName` options _[`#9581`](https://github.com/electron-userland/electron-builder/pull/9581) [`b7df0bc`](https://github.com/electron-userland/electron-builder/commit/b7df0bcef5790814fd6df187346dcec625dc681e) [@asamofal](https://github.com/asamofal)_

### Patch Changes

- Fix: parseNameVersion correctly splits scoped packages with link: paths _[`#9653`](https://github.com/electron-userland/electron-builder/pull/9653) [`a69928f`](https://github.com/electron-userland/electron-builder/commit/a69928f28cd33a487a3158bd5c3ad040906d3c30) [@davidebaraldo](https://github.com/davidebaraldo)_
- Fix(normalizePackageData): check bd variable instead of string "bd" _[`#9669`](https://github.com/electron-userland/electron-builder/pull/9669) [`b072e92`](https://github.com/electron-userland/electron-builder/commit/b072e92bd31b84df506deaf6156cc6109c7ef0f5) [@Sandblaze05](https://github.com/Sandblaze05)_
- Fix(appimage): add entry for patched appimage toolset bundle to resolve issues on Ubuntu 25.1.0 _[`#9673`](https://github.com/electron-userland/electron-builder/pull/9673) [`3958d8b`](https://github.com/electron-userland/electron-builder/commit/3958d8b6cb7b74458ea541738af6ac753d2cf83a) [@mmaietta](https://github.com/mmaietta)_
- Fix(appimage): use /usr/bin/env in hashbang so it works in non FHS distros _[`#9664`](https://github.com/electron-userland/electron-builder/pull/9664) [`f71b101`](https://github.com/electron-userland/electron-builder/commit/f71b101be964bdcc2b84fcf281441372105def00) [@lucasew](https://github.com/lucasew)_
- Fix: respect electron*builder_binaries_mirror in downloadArtifact *[`#9631`](https://github.com/electron-userland/electron-builder/pull/9631) [`0c8fc41`](https://github.com/electron-userland/electron-builder/commit/0c8fc415debf0dc7e19e8ffd9c06db100ef41f11) [@ysansan98](https://github.com/ysansan98)\_

  downloadArtifact() was ignoring electron_builder_binaries_mirror and falling back
  to electron_mirror due to @electron/get behavior. This affected dmg-builder
  (macOS) and appimage-tools (Linux) downloads.

  - Extract getBinariesMirrorUrl() to share mirror URL resolution
  - Use the helper in both downloadArtifact() and getBinFromUrl()
  - Ensure custom mirrors are respected for all binary downloads

<details><summary>Updated 5 dependencies</summary>

<small>

[`b7df0bc`](https://github.com/electron-userland/electron-builder/commit/b7df0bcef5790814fd6df187346dcec625dc681e)

</small>

- `electron-publish@26.9.0`
- `builder-util-runtime@9.6.0`
- `dmg-builder@26.9.0`
- `electron-builder-squirrel-windows@26.9.0`
- `builder-util@26.9.0`

</details>

## 26.8.2

### Patch Changes

- Fix: handle pnpm deduped dependencies correctly in node module collector _[`#9618`](https://github.com/electron-userland/electron-builder/pull/9618) [`b348df0`](https://github.com/electron-userland/electron-builder/commit/b348df0ba409fee488288ead097ac900141a6dad) [@beyondkmp](https://github.com/beyondkmp)_
- Fix: filter electronLanguages with startsWith filter for generous matching _[`#9605`](https://github.com/electron-userland/electron-builder/pull/9605) [`f2c0547`](https://github.com/electron-userland/electron-builder/commit/f2c0547d2fa63d42636713415d4100aceb443e00) [@mmaietta](https://github.com/mmaietta)_
- Fix mksquashfs ENOENT when appimage tool paths are relative _[`#9610`](https://github.com/electron-userland/electron-builder/pull/9610) [`52dc667`](https://github.com/electron-userland/electron-builder/commit/52dc6676f8fb8157e60a55df8021988bf6c48286) [@f-io](https://github.com/f-io)_
- Fix: regenerate schema to unblock CI _[`#9608`](https://github.com/electron-userland/electron-builder/pull/9608) [`4e83aeb`](https://github.com/electron-userland/electron-builder/commit/4e83aeb610aad811413bfd626656dabc081957a3) [@mmaietta](https://github.com/mmaietta)_
- Fix(win): regenerate app exe if header of the asar has changed so that asar integrity properly matches _[`#9607`](https://github.com/electron-userland/electron-builder/pull/9607) [`02a9105`](https://github.com/electron-userland/electron-builder/commit/02a9105d1c4420e418d740dfa0bbbd22d5b44735) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

[`5d4651d`](https://github.com/electron-userland/electron-builder/commit/5d4651dbb29d0730d0fb3be96de79d9348c0a99c)

</small>

- `electron-builder-squirrel-windows@26.8.2`
- `dmg-builder@26.8.2`

</details>

## 26.8.1

### Patch Changes

- Chore: add logging summary to end of node collector to flag any special cases/alerts _[`#9587`](https://github.com/electron-userland/electron-builder/pull/9587) [`4edd695`](https://github.com/electron-userland/electron-builder/commit/4edd6950454d369ef8994e5a1ad64f1d0c7b7643) [@mmaietta](https://github.com/mmaietta)_
- Fix(AppImage): fix mime type directory in AppDir _[`#9589`](https://github.com/electron-userland/electron-builder/pull/9589) [`8940ec6`](https://github.com/electron-userland/electron-builder/commit/8940ec63bac6450ed9b7c5e761954f08e6fa4242) [@sabonerune](https://github.com/sabonerune)_
- Fix: use package key when reading from dependency list instead of package `from` to not mislabel package-version strings _[`#9583`](https://github.com/electron-userland/electron-builder/pull/9583) [`dde4309`](https://github.com/electron-userland/electron-builder/commit/dde4309b9114e06d0826e8badc2cb968ceb75642) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`4edd695`](https://github.com/electron-userland/electron-builder/commit/4edd6950454d369ef8994e5a1ad64f1d0c7b7643)

</small>

- `builder-util@26.8.1`
- `dmg-builder@26.8.1`
- `electron-builder-squirrel-windows@26.8.1`
- `electron-publish@26.8.1`

</details>

## 26.8.0

### Minor Changes

- Feat: adding support for static appimage runtime via new toolset _[`#9558`](https://github.com/electron-userland/electron-builder/pull/9558) [`c18f0eb`](https://github.com/electron-userland/electron-builder/commit/c18f0eb26bd9ba366b45e0ff9e85cdee0daba4ef) [@mmaietta](https://github.com/mmaietta)_
- Feat(win): adding support for latest artifacts for win-codesign tooling to be pulled from `electron-builder-binaries` _[`#9430`](https://github.com/electron-userland/electron-builder/pull/9430) [`1b39a8e`](https://github.com/electron-userland/electron-builder/commit/1b39a8e23c019a0e61fbe1fe5e973113036d255b) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore: silence test console logging and throw more helpful error in msiWrapped targetr _[`#9572`](https://github.com/electron-userland/electron-builder/pull/9572) [`cd7c0d9`](https://github.com/electron-userland/electron-builder/commit/cd7c0d9a73cf63e2125ef5873bd0c2f392c211dc) [@mmaietta](https://github.com/mmaietta)_
- Fix: Windows build failure due to Node.js path with spaces _[`#9566`](https://github.com/electron-userland/electron-builder/pull/9566) [`769b608`](https://github.com/electron-userland/electron-builder/commit/769b6080a7258205e2ea7cac74526765b80f7e0f) [@copilot-swe-agent](https://github.com/apps/copilot-swe-agent)_
- Refactor: simplify YarnNodeModulesCollector by extending NpmNodeModulesCollector _[`#9506`](https://github.com/electron-userland/electron-builder/pull/9506) [`1b113b7`](https://github.com/electron-userland/electron-builder/commit/1b113b758dffa346df8dce91185800293a68b6fd) [@beyondkmp](https://github.com/beyondkmp)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`cd7c0d9`](https://github.com/electron-userland/electron-builder/commit/cd7c0d9a73cf63e2125ef5873bd0c2f392c211dc) [`9ba36f9`](https://github.com/electron-userland/electron-builder/commit/9ba36f98791bc8d2393297dbca1133d03be6260a)

</small>

- `builder-util@26.8.0`
- `dmg-builder@26.8.0`
- `electron-builder-squirrel-windows@26.8.0`
- `electron-publish@26.8.0`

</details>

## 26.7.0

### Minor Changes

- Feat: add `size` and `shrink` options to DmgOptions for explicit DMG filesystem size control _[`#9543`](https://github.com/electron-userland/electron-builder/pull/9543) [`bfee115`](https://github.com/electron-userland/electron-builder/commit/bfee115b185fa4dcb14b0fae6ccee1adc4d4590e) [@BarakXYZ](https://github.com/BarakXYZ)_
- Adding optional config property `capabilities` to AppxOptions (#9436) _[`#9437`](https://github.com/electron-userland/electron-builder/pull/9437) [`3fa2d89`](https://github.com/electron-userland/electron-builder/commit/3fa2d894ac609d0d819d7adb80ff50bfca08039f) [@regnete](https://github.com/regnete)_

### Patch Changes

- Fix(linux): after-install.tpl: Fix `stdio` redirects in `update-alternative` invocation _[`#9536`](https://github.com/electron-userland/electron-builder/pull/9536) [`ec9e2db`](https://github.com/electron-userland/electron-builder/commit/ec9e2dbbd864f0858cf0d3b719ad75a84c59f29c) [@joshtriplett](https://github.com/joshtriplett)_
- Fix: properly detecting npm duplicate entries and correlating `_dependencies` property against any duplicated `dependencies`. (npm collector also covers yarn berry) _[`#9548`](https://github.com/electron-userland/electron-builder/pull/9548) [`aec9157`](https://github.com/electron-userland/electron-builder/commit/aec9157b5124acf9409a46461eca86cb1212831b) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): update `tar` again _[`#9547`](https://github.com/electron-userland/electron-builder/pull/9547) [`64b40fe`](https://github.com/electron-userland/electron-builder/commit/64b40fe75a5464db19721e5a6dd9a6930196aaac) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

[`bfee115`](https://github.com/electron-userland/electron-builder/commit/bfee115b185fa4dcb14b0fae6ccee1adc4d4590e)

</small>

- `dmg-builder@26.7.0`
- `electron-builder-squirrel-windows@26.7.0`

</details>

## 26.6.0

### Minor Changes

- Feat(flatpak): use configuration for `executableArgs` _[`#9530`](https://github.com/electron-userland/electron-builder/pull/9530) [`d56550f`](https://github.com/electron-userland/electron-builder/commit/d56550f75828ef3c097377264336794f2f65da86) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix(nsis): allow $INSTDIR to be removed _[`#9520`](https://github.com/electron-userland/electron-builder/pull/9520) [`cf10da8`](https://github.com/electron-userland/electron-builder/commit/cf10da8d4988399232e5db62fe533789bdc816b2) [@liamcmitchell](https://github.com/liamcmitchell)_
- Feat: update `dmgbuild` and migrate to portable `dmgbuild` python bundle. Fixes `badge-icon` property _[`#9516`](https://github.com/electron-userland/electron-builder/pull/9516) [`9b1dbb2`](https://github.com/electron-userland/electron-builder/commit/9b1dbb2f56662b2072662ed7432228e1c4437640) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): updating electron/rebuild, tar, and form-data to latest releases _[`#9528`](https://github.com/electron-userland/electron-builder/pull/9528) [`e46b407`](https://github.com/electron-userland/electron-builder/commit/e46b4074edf8c74849738d2dafcdb106da47e27c) [@mmaietta](https://github.com/mmaietta)_
- Fix: pnpm collector returning zero modules _[`#9535`](https://github.com/electron-userland/electron-builder/pull/9535) [`88070e9`](https://github.com/electron-userland/electron-builder/commit/88070e95e602aa1e6985d770cb4c279fea58a4a6) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 3 dependencies</summary>

<small>

[`9b1dbb2`](https://github.com/electron-userland/electron-builder/commit/9b1dbb2f56662b2072662ed7432228e1c4437640) [`e46b407`](https://github.com/electron-userland/electron-builder/commit/e46b4074edf8c74849738d2dafcdb106da47e27c)

</small>

- `dmg-builder@26.6.0`
- `electron-publish@26.6.0`
- `electron-builder-squirrel-windows@26.6.0`

</details>

## 26.5.0

### Minor Changes

- Feat: add support for dmgbuild's badge-icon configuration _[`#9513`](https://github.com/electron-userland/electron-builder/pull/9513) [`b1d6e24`](https://github.com/electron-userland/electron-builder/commit/b1d6e2417001977d12dc8365e6c5ceb5ac9d49c9) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore: running `eslint --fix` on more files _[`#9502`](https://github.com/electron-userland/electron-builder/pull/9502) [`6c20eeb`](https://github.com/electron-userland/electron-builder/commit/6c20eeb1cf9fd10980cde3c9ce0602fa6b7c6972) [@mmaietta](https://github.com/mmaietta)_
- Fix: Windows build fails with spawn EINVAL after Node.js security fix _[`#9489`](https://github.com/electron-userland/electron-builder/pull/9489) [`3022f0f`](https://github.com/electron-userland/electron-builder/commit/3022f0f840c893d14beb82d638bedb8ed27d7ae6) [@mmaietta](https://github.com/mmaietta)_
- Chore: update tar to latest release 7.5.3 to resolve dependabot _[`#9514`](https://github.com/electron-userland/electron-builder/pull/9514) [`2c11709`](https://github.com/electron-userland/electron-builder/commit/2c11709b6a330628095ec46c51435a40b6761710) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

[`666d85a`](https://github.com/electron-userland/electron-builder/commit/666d85a8b626492c8195355d3d152f76c96bcb8f) [`b1d6e24`](https://github.com/electron-userland/electron-builder/commit/b1d6e2417001977d12dc8365e6c5ceb5ac9d49c9)

</small>

- `dmg-builder@26.5.0`
- `electron-builder-squirrel-windows@26.5.0`

</details>

## 26.4.1

### Patch Changes

- Fix: delete default macOS appPlist keys using extendInfo when set Nullish _[`#9481`](https://github.com/electron-userland/electron-builder/pull/9481) [`cb5b9c6`](https://github.com/electron-userland/electron-builder/commit/cb5b9c6e47686b0329dbf808b36587a82db03d3b) [@Lemonexe](https://github.com/Lemonexe)_
- Fix: pnpm "Invalid string length" errors during node module collection _[`#9470`](https://github.com/electron-userland/electron-builder/pull/9470) [`d38ae8e`](https://github.com/electron-userland/electron-builder/commit/d38ae8e666ca3769dfa091643ef816632f6e206f) [@danteissaias](https://github.com/danteissaias)_
- Fix: post-process parent directories of unpacked files to avoid overeager unpacking _[`#9419`](https://github.com/electron-userland/electron-builder/pull/9419) [`1c94529`](https://github.com/electron-userland/electron-builder/commit/1c945290a38cc4b6070a4e756db58354aee5e683) [@mmaietta](https://github.com/mmaietta)_
- Deprecate: warn about implicit publishing in CI _[`#9475`](https://github.com/electron-userland/electron-builder/pull/9475) [`ef43f42`](https://github.com/electron-userland/electron-builder/commit/ef43f42c2532ae3501071c6329f3dd058a91fd7f) [@biw](https://github.com/biw)_
- Fix: aliased packages not packaged with the correct name _[`#9492`](https://github.com/electron-userland/electron-builder/pull/9492) [`25b5dd2`](https://github.com/electron-userland/electron-builder/commit/25b5dd2b4a87554640c99ffef376af8703f69a3d) [@iamEvanYT](https://github.com/iamEvanYT)_
- Chore: migrating manual Node Module collector to seperate filesystem traversal class _[`#9440`](https://github.com/electron-userland/electron-builder/pull/9440) [`97e5503`](https://github.com/electron-userland/electron-builder/commit/97e5503cecfcdfd9dddf1c4b321d52b5d5a94f83) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`c3af390`](https://github.com/electron-userland/electron-builder/commit/c3af390ec67becfe548a8c83f0d3ba828c28b751) [`97e5503`](https://github.com/electron-userland/electron-builder/commit/97e5503cecfcdfd9dddf1c4b321d52b5d5a94f83)

</small>

- `dmg-builder@26.4.1`
- `builder-util@26.4.1`
- `electron-builder-squirrel-windows@26.4.1`
- `electron-publish@26.4.1`

</details>

## 26.4.0

### Minor Changes

- Feat: allow platform specific build options to override top-level publish configuration _[`#9425`](https://github.com/electron-userland/electron-builder/pull/9425) [`5f962f9`](https://github.com/electron-userland/electron-builder/commit/5f962f9cae875da1208caa96fe040b2fe9224ea7) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Fix: disable corepack strict mode (with optional override) to allow `npm list` to work on yarn berry and bun project setups _[`#9443`](https://github.com/electron-userland/electron-builder/pull/9443) [`e70da99`](https://github.com/electron-userland/electron-builder/commit/e70da99e34c1cc913b237c5a58456bf752a378bc) [@mmaietta](https://github.com/mmaietta)_
- Fix: add signing queue for Windows packager to avoid concurrent signing with AzureTrustedSigning _[`#9454`](https://github.com/electron-userland/electron-builder/pull/9454) [`b66832d`](https://github.com/electron-userland/electron-builder/commit/b66832d6fc633b4b12ccdffc0501c6d31b48a85e) [@mmaietta](https://github.com/mmaietta)_
- Chore: The url.parse() function has been deprecated in Node 24. Migrating to `url.URL` _[`#9417`](https://github.com/electron-userland/electron-builder/pull/9417) [`9110cb4`](https://github.com/electron-userland/electron-builder/commit/9110cb432e273d526e40f02337167544ed371605) [@mmaietta](https://github.com/mmaietta)_
- Fix: search app directory before package directory to respect two-package.json project setups _[`#9450`](https://github.com/electron-userland/electron-builder/pull/9450) [`39ae6a7`](https://github.com/electron-userland/electron-builder/commit/39ae6a7fb7109e8ab865fd1438592440110f4b71) [@mmaietta](https://github.com/mmaietta)_
- Chore: cleanup logging for node module collectors by detecting non-installed optional deps _[`#9456`](https://github.com/electron-userland/electron-builder/pull/9456) [`78910a9`](https://github.com/electron-userland/electron-builder/commit/78910a913bb93c9e429bf8699338a8bf58f5d411) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.4.0`
- `electron-builder-squirrel-windows@26.4.0`

</details>

## 26.3.6

### Patch Changes

- Fix: ensure correct dependency graph extraction order and yarn berry \_dependencies support _[`#9439`](https://github.com/electron-userland/electron-builder/pull/9439) [`bdfc76b`](https://github.com/electron-userland/electron-builder/commit/bdfc76bf18cb02a38aa7b3624c9fb865c910c393) [@beyondkmp](https://github.com/beyondkmp)_
- Chore: retry cleanup on EBUSY errors _[`#9432`](https://github.com/electron-userland/electron-builder/pull/9432) [`693629c`](https://github.com/electron-userland/electron-builder/commit/693629c7990958ccbf60bd7d59824afc139dc1c2) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.3.6`
- `electron-builder-squirrel-windows@26.3.6`

</details>

## 26.3.5

### Patch Changes

- Fix: validate package version when traversing directories in search of a matching node module _[`#9424`](https://github.com/electron-userland/electron-builder/pull/9424) [`e3f3592`](https://github.com/electron-userland/electron-builder/commit/e3f3592cfa8043c646d1791fa7f41feb45556ea9) [@mmaietta](https://github.com/mmaietta)_
- Fix: check if custom nsis and/or nsis resources paths is not purely white space _[`#9420`](https://github.com/electron-userland/electron-builder/pull/9420) [`05e0bc7`](https://github.com/electron-userland/electron-builder/commit/05e0bc7becf4057e7f7794597a57f33d23894f4b) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): unpinning semver and updating it for app-builder-lib and electron-updater _[`#9349`](https://github.com/electron-userland/electron-builder/pull/9349) [`e043df5`](https://github.com/electron-userland/electron-builder/commit/e043df57604fb029fd8f9cf7d835b8366ee71aa6) [@panther7](https://github.com/panther7)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.3.5`
- `electron-builder-squirrel-windows@26.3.5`

</details>

## 26.3.4

### Patch Changes

- Fix: converting all node collector logic from using promise.all to sequential awaits _[`#9414`](https://github.com/electron-userland/electron-builder/pull/9414) [`e34be3b`](https://github.com/electron-userland/electron-builder/commit/e34be3b3e8486c20cac316b4ae978ce275ea9cf7) [@mmaietta](https://github.com/mmaietta)_
- Fix: use correct types for makeUniversalApp (e.g. undefined instead of null)" _[`#9416`](https://github.com/electron-userland/electron-builder/pull/9416) [`ada111e`](https://github.com/electron-userland/electron-builder/commit/ada111ebe82d9487c27441969ab15899bafad4c9) [@mmaietta](https://github.com/mmaietta)_
- Fix: use `projectRoot` instead of `workspaceRoot` for yarn*berry package manager *[`#9415`](https://github.com/electron-userland/electron-builder/pull/9415) [`4d24ebd`](https://github.com/electron-userland/electron-builder/commit/4d24ebd79ea33d8d9afa4a4bf18af90e968d0ff3) [@mmaietta](https://github.com/mmaietta)\_
- Fix(pkg): support arm64-only MAS submissions by setting correct hostArchitectures in distribution XML _[`#9409`](https://github.com/electron-userland/electron-builder/pull/9409) [`b81c253`](https://github.com/electron-userland/electron-builder/commit/b81c2539c4da4630b9e955f3afa6ec76cb30447b) [@davej](https://github.com/davej)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`2faee4d`](https://github.com/electron-userland/electron-builder/commit/2faee4d941d16c6f52d6c793c709a77ccfb79d0a) [`da1d768`](https://github.com/electron-userland/electron-builder/commit/da1d7687c6d2d2db8e319e371ba001c946bf130c)

</small>

- `builder-util@26.3.4`
- `dmg-builder@26.3.4`
- `electron-builder-squirrel-windows@26.3.4`
- `electron-publish@26.3.4`

</details>

## 26.3.3

### Patch Changes

- Fix: double check yarn hoisted mode for each node module - yarn classic doesn't perma-hoist _[`#9401`](https://github.com/electron-userland/electron-builder/pull/9401) [`241c53a`](https://github.com/electron-userland/electron-builder/commit/241c53a598d9eb566de06059b4aa2f2d97d8712c) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.3.3`
- `electron-builder-squirrel-windows@26.3.3`

</details>

## 26.3.2

### Patch Changes

- Fix: allow home dir when it's symlinked from /var/home _[`#9389`](https://github.com/electron-userland/electron-builder/pull/9389) [`0cd0831`](https://github.com/electron-userland/electron-builder/commit/0cd0831ec1c23b4fb4d701c10d586cb83d4ed2ed) [@mmaietta](https://github.com/mmaietta)_
- Perf: optimize duplicate checking in asar packager using Set _[`#9386`](https://github.com/electron-userland/electron-builder/pull/9386) [`7f7113d`](https://github.com/electron-userland/electron-builder/commit/7f7113dc435a427ca4ff041fb138512ac0bdeaaa) [@beyondkmp](https://github.com/beyondkmp)_
- Fix: returning actual path in hoisted mode for pnpm since it can still return virtual paths _[`#9392`](https://github.com/electron-userland/electron-builder/pull/9392) [`65eecac`](https://github.com/electron-userland/electron-builder/commit/65eecac1bec8fb5667621bdba4f1d2b1c75230b5) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 2 dependencies</summary>

<small>

</small>

- `dmg-builder@26.3.2`
- `electron-builder-squirrel-windows@26.3.2`

</details>

## 26.3.1

### Patch Changes

- Fix: properly collect node*modules when they're ESM and we're node>=16 *[`#9380`](https://github.com/electron-userland/electron-builder/pull/9380) [`ec0a851`](https://github.com/electron-userland/electron-builder/commit/ec0a85179b4508c372667f55e395d8b27c58a046) [@mmaietta](https://github.com/mmaietta)\_
- Fix: Use `yarn config --json` to parse yarn berry (output varies v2-4) _[`#9371`](https://github.com/electron-userland/electron-builder/pull/9371) [`2f3e7e1`](https://github.com/electron-userland/electron-builder/commit/2f3e7e1e67dd30c4987c33172ca6857ee0a2fc14) [@mmaietta](https://github.com/mmaietta)_
- Fix: upgrade fpm to 1.17.0 _[`#9381`](https://github.com/electron-userland/electron-builder/pull/9381) [`6171472`](https://github.com/electron-userland/electron-builder/commit/617147281ceb53e9d40be852678131d2832abd79) [@mmaietta](https://github.com/mmaietta)_
- Fix: node 14 vs 15+ promisify warning on child*process.exec *[`#9374`](https://github.com/electron-userland/electron-builder/pull/9374) [`ef364d3`](https://github.com/electron-userland/electron-builder/commit/ef364d32c4fa78200249916af934b5235e04ba3e) [@mmaietta](https://github.com/mmaietta)\_
- Fix: `install-app-deps` missing `workspaceRoot` for passing `projectRootPath` into electron/rebuild _[`#9376`](https://github.com/electron-userland/electron-builder/pull/9376) [`45a1683`](https://github.com/electron-userland/electron-builder/commit/45a1683400b6525998256d83059ce7b562098eb1) [@mmaietta](https://github.com/mmaietta)_
- Fix: cleanup actool output file handle after spawn _[`#9373`](https://github.com/electron-userland/electron-builder/pull/9373) [`1607820`](https://github.com/electron-userland/electron-builder/commit/160782067f904b61d53eb28368aea58022fe1717) [@mmaietta](https://github.com/mmaietta)_
- Chore(deps): update dependency js-yaml to v4.1.1 [security] _[`#9375`](https://github.com/electron-userland/electron-builder/pull/9375) [`ed8ea12`](https://github.com/electron-userland/electron-builder/commit/ed8ea12f7c2ccf3e52079a5aa9517f1342448c52) [@renovate](https://github.com/apps/renovate)_

<details><summary>Updated 4 dependencies</summary>

<small>

[`ec0a851`](https://github.com/electron-userland/electron-builder/commit/ec0a85179b4508c372667f55e395d8b27c58a046) [`82c07af`](https://github.com/electron-userland/electron-builder/commit/82c07af19f7f3447f3a693a641bad7261e6b924f)

</small>

- `builder-util@26.3.1`
- `dmg-builder@26.3.1`
- `electron-builder-squirrel-windows@26.3.1`
- `electron-publish@26.3.1`

</details>

## 26.3.0

### Minor Changes

- Feat: support `corepack` and `packageManager` field and add related unit tests _[`#9309`](https://github.com/electron-userland/electron-builder/pull/9309) [`b741b72`](https://github.com/electron-userland/electron-builder/commit/b741b726daeb06080ab1cf46a93d318fd89ae4e7) [@mmaietta](https://github.com/mmaietta)_
- Feat: adding bun node*module collector support *[`#9357`](https://github.com/electron-userland/electron-builder/pull/9357) [`811d13d`](https://github.com/electron-userland/electron-builder/commit/811d13d730fe78ee2e721b7c537e8b3e5579a4f0) [@mmaietta](https://github.com/mmaietta)\_
- Feat: allowing negative patterns to be provided for `signExts` as signing overrides _[`#9335`](https://github.com/electron-userland/electron-builder/pull/9335) [`16c8fa1`](https://github.com/electron-userland/electron-builder/commit/16c8fa19b288770a6d24164e562a353877e59536) [@mmaietta](https://github.com/mmaietta)_

### Patch Changes

- Chore: bumping version packages of all packages to trigger Trusted Signing provedance release _[`#9362`](https://github.com/electron-userland/electron-builder/pull/9362) [`030269b`](https://github.com/electron-userland/electron-builder/commit/030269bca94b5e3621dbf8883976e1f85a1524f0) [@mmaietta](https://github.com/mmaietta)_
- Fix(mac): handle `undefined` cert password with empty string fallback _[`#9359`](https://github.com/electron-userland/electron-builder/pull/9359) [`d8ad468`](https://github.com/electron-userland/electron-builder/commit/d8ad468cbf13ffb46889bbe0ba9f8c6d8ec1ac8f) [@davej](https://github.com/davej)_
- Fix: fix ci-info import for detecting CI _[`#9356`](https://github.com/electron-userland/electron-builder/pull/9356) [`2e0837b`](https://github.com/electron-userland/electron-builder/commit/2e0837b279156ad5b60a71d1e2733b495c192f5a) [@mmaietta](https://github.com/mmaietta)_

<details><summary>Updated 5 dependencies</summary>

<small>

[`030269b`](https://github.com/electron-userland/electron-builder/commit/030269bca94b5e3621dbf8883976e1f85a1524f0) [`16c8fa1`](https://github.com/electron-userland/electron-builder/commit/16c8fa19b288770a6d24164e562a353877e59536)

</small>

- `builder-util@26.3.0`
- `builder-util-runtime@9.5.1`
- `dmg-builder@26.3.0`
- `electron-builder-squirrel-windows@26.3.0`
- `electron-publish@26.3.0`

</details>

## 26.2.0

### Minor Changes

- [#9333](https://github.com/electron-userland/electron-builder/pull/9333) [`6a49f85c69a22844729033f023249975f47a28f1`](https://github.com/electron-userland/electron-builder/commit/6a49f85c69a22844729033f023249975f47a28f1) Thanks [@chroberino](https://github.com/chroberino)! - feat: Allow local nsis-resources via env var `ELECTRON_BUILDER_NSIS_RESOURCES_DIR`

- [#9279](https://github.com/electron-userland/electron-builder/pull/9279) [`b6a34c00c35e42dc279a55d672558ea7badc7fcd`](https://github.com/electron-userland/electron-builder/commit/b6a34c00c35e42dc279a55d672558ea7badc7fcd) Thanks [@iamEvanYT](https://github.com/iamEvanYT)! - feat: support Icon Composer icons for macOS

### Patch Changes

- [#9282](https://github.com/electron-userland/electron-builder/pull/9282) [`836a15c6c70abf8582aaa63603e14f77d5fa3f89`](https://github.com/electron-userland/electron-builder/commit/836a15c6c70abf8582aaa63603e14f77d5fa3f89) Thanks [@naderhen](https://github.com/naderhen)! - NSIS: Fix non-utilized for Silent Flag in Uninstaller

- [#9334](https://github.com/electron-userland/electron-builder/pull/9334) [`21623e1b037e4509af04e767ca1c1458682b0eba`](https://github.com/electron-userland/electron-builder/commit/21623e1b037e4509af04e767ca1c1458682b0eba) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: remove "beta" labels from a few features

- [#9300](https://github.com/electron-userland/electron-builder/pull/9300) [`0835fbcac0a0cfb0f34355699812cc85db035ad4`](https://github.com/electron-userland/electron-builder/commit/0835fbcac0a0cfb0f34355699812cc85db035ad4) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: updating pnpm and setting minimumReleaseAge to 1 week

- [#9346](https://github.com/electron-userland/electron-builder/pull/9346) [`d19387174365c85968034149be43d80a39e7335f`](https://github.com/electron-userland/electron-builder/commit/d19387174365c85968034149be43d80a39e7335f) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: revert PR https://github.com/electron-userland/electron-builder/pull/9068 due to breaking change

- [#9337](https://github.com/electron-userland/electron-builder/pull/9337) [`f4d7924a082fbb9113d52782430f82b1f0ffcb52`](https://github.com/electron-userland/electron-builder/commit/f4d7924a082fbb9113d52782430f82b1f0ffcb52) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: change default value of disable_wayland depending on electron version (in order to support elevtron >38)

- Updated dependencies []:
  - dmg-builder@26.2.0
  - electron-builder-squirrel-windows@26.2.0

## 26.1.0

### Minor Changes

- [#9263](https://github.com/electron-userland/electron-builder/pull/9263) [`08773afadfe10911ed1dff084fefe1024c5a74d8`](https://github.com/electron-userland/electron-builder/commit/08773afadfe10911ed1dff084fefe1024c5a74d8) Thanks [@bimusiek](https://github.com/bimusiek)! - feat: Expanding `${arch}` macro properly for `mac.binaries` in case of native node packages for unpacked files for macos `universal` target

- [#9209](https://github.com/electron-userland/electron-builder/pull/9209) [`6fd391d9e8390c00c8b0674d8ac3a5b7b6f0f19f`](https://github.com/electron-userland/electron-builder/commit/6fd391d9e8390c00c8b0674d8ac3a5b7b6f0f19f) Thanks [@daihere1993](https://github.com/daihere1993)! - feat: Support gitlab publisher

### Patch Changes

- [#9299](https://github.com/electron-userland/electron-builder/pull/9299) [`9f06a859f9c82b305d0a43c5b6e8c47d1c7451f1`](https://github.com/electron-userland/electron-builder/commit/9f06a859f9c82b305d0a43c5b6e8c47d1c7451f1) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: removes dynamic eval and utilizes a js helper file for trying `await import` and `require` that is then copied into the final npm package

- [#9301](https://github.com/electron-userland/electron-builder/pull/9301) [`85cb4d031a060976b2519665b98294bb3c735aa0`](https://github.com/electron-userland/electron-builder/commit/85cb4d031a060976b2519665b98294bb3c735aa0) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): updating semver to 7.7.2

- [#9293](https://github.com/electron-userland/electron-builder/pull/9293) [`e5f5799fbb193a7a8700fcaaf1ab9e79c9c694ce`](https://github.com/electron-userland/electron-builder/commit/e5f5799fbb193a7a8700fcaaf1ab9e79c9c694ce) Thanks [@drivron](https://github.com/drivron)! - fix: incorrect cache name set when ELECTRON_BUILDER_CACHE env var is present

- [#9274](https://github.com/electron-userland/electron-builder/pull/9274) [`38c2085e9a344812d32611d197d1df66d6644b45`](https://github.com/electron-userland/electron-builder/commit/38c2085e9a344812d32611d197d1df66d6644b45) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: Optional dep's path cannot find in newest npm

- [#9262](https://github.com/electron-userland/electron-builder/pull/9262) [`c51f96272517c08a09504445fb31e61326e0c381`](https://github.com/electron-userland/electron-builder/commit/c51f96272517c08a09504445fb31e61326e0c381) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: enhance package manager detection to support Yarn Berry (#9261)

- [#9285](https://github.com/electron-userland/electron-builder/pull/9285) [`193abcf78691b145dd1f406ac5521e88beec0a5c`](https://github.com/electron-userland/electron-builder/commit/193abcf78691b145dd1f406ac5521e88beec0a5c) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update electron/rebuild to resolve node-gyp dependency issue

- Updated dependencies [[`6fd391d9e8390c00c8b0674d8ac3a5b7b6f0f19f`](https://github.com/electron-userland/electron-builder/commit/6fd391d9e8390c00c8b0674d8ac3a5b7b6f0f19f)]:
  - builder-util-runtime@9.5.0
  - electron-publish@26.1.0
  - dmg-builder@26.1.0
  - electron-builder-squirrel-windows@26.1.0
  - builder-util@26.1.0

## 26.0.20

### Patch Changes

- [#9231](https://github.com/electron-userland/electron-builder/pull/9231) [`f262a735`](https://github.com/electron-userland/electron-builder/commit/f262a7358dafe189b5d9bf06d7be43478ee35faa) Thanks [@rastiqdev](https://github.com/rastiqdev)! - fix: add quotation marks around variable in AppArmor profile

- [#9216](https://github.com/electron-userland/electron-builder/pull/9216) [`44b28997`](https://github.com/electron-userland/electron-builder/commit/44b28997f15314730d1bb69303a47dc26f7950d1) Thanks [@taylorhadden](https://github.com/taylorhadden)! - feat(github): Add `tagNamePrefix` option and deprecate `vPrefixedTagName`

- [#9245](https://github.com/electron-userland/electron-builder/pull/9245) [`3735881f`](https://github.com/electron-userland/electron-builder/commit/3735881f3259d0638d24fadc75809e5ea76114d7) Thanks [@dlon](https://github.com/dlon)! - fix(nsis): undefined vars when `customCheckAppRunning` is defined

- [#9260](https://github.com/electron-userland/electron-builder/pull/9260) [`49c782cb`](https://github.com/electron-userland/electron-builder/commit/49c782cb838e495f60c4d284df8ab4b56b619da9) Thanks [@Julusian](https://github.com/Julusian)! - fix(app-builder-lib): Change dependency collection to parse from root to better handle monorepos

- [#9219](https://github.com/electron-userland/electron-builder/pull/9219) [`cf0ac45d`](https://github.com/electron-userland/electron-builder/commit/cf0ac45db79e3e3ff1cef3ad931f7272646d1cb1) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix(yarn): check for dependencies in both projectDir and appDir during installation

- [#9217](https://github.com/electron-userland/electron-builder/pull/9217) [`e9251f47`](https://github.com/electron-userland/electron-builder/commit/e9251f4725f1f7c14c9792f5af8053dde1793d6a) Thanks [@sabonerune](https://github.com/sabonerune)! - fix(nsis): Fix file associations according to the Windows documentation

- [#9257](https://github.com/electron-userland/electron-builder/pull/9257) [`b778686f`](https://github.com/electron-userland/electron-builder/commit/b778686fb7f9294ec74bcb9a213a7f311a21357e) Thanks [@DamonYu6](https://github.com/DamonYu6)! - fix detect wrong package manager for two package.json structure

- Updated dependencies [[`44b28997`](https://github.com/electron-userland/electron-builder/commit/44b28997f15314730d1bb69303a47dc26f7950d1), [`0ad8f91c`](https://github.com/electron-userland/electron-builder/commit/0ad8f91cd5478a2063eb9e20df47797c8b42d48c), [`9997660e`](https://github.com/electron-userland/electron-builder/commit/9997660e20cbdaa4ddb01d1c6078dea91097d6f0), [`7c7fd6ca`](https://github.com/electron-userland/electron-builder/commit/7c7fd6ca240eda72048835f754adac92c4ab4e8c), [`c54a0609`](https://github.com/electron-userland/electron-builder/commit/c54a0609753a11d032f87e727eccbab1f6836081)]:
  - builder-util-runtime@9.4.0
  - electron-publish@26.0.20
  - electron-builder-squirrel-windows@26.0.20
  - builder-util@26.0.20
  - dmg-builder@26.0.20

## 26.0.19

### Patch Changes

- [#9197](https://github.com/electron-userland/electron-builder/pull/9197) [`6cc5d2ee`](https://github.com/electron-userland/electron-builder/commit/6cc5d2ee45250aae4a05872ae5b800a9e5cca939) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: change installOptions to use npm in yarn PM

- [#9196](https://github.com/electron-userland/electron-builder/pull/9196) [`21e4ea23`](https://github.com/electron-userland/electron-builder/commit/21e4ea23819a9133c9166df85e3f0ba54e5a6326) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix(nsis): implement custom function to handle /D parameter with spaces

- [#9069](https://github.com/electron-userland/electron-builder/pull/9069) [`c9480bc0`](https://github.com/electron-userland/electron-builder/commit/c9480bc0a170cfad1cb3dfcedc7110d39b6cbd26) Thanks [@panther7](https://github.com/panther7)! - feat(nsis): terminate only processes running in installation folder

- [#9177](https://github.com/electron-userland/electron-builder/pull/9177) [`35f5f6e5`](https://github.com/electron-userland/electron-builder/commit/35f5f6e55762ffc377fcd5587a8cea8753184d50) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: remove `shell: true` from node_modules collector so as to prevent shell console logging from malforming the json output

- Updated dependencies [[`1a6ea016`](https://github.com/electron-userland/electron-builder/commit/1a6ea016b7793c75e7586e0e14d5f26d3535c292), [`35f5f6e5`](https://github.com/electron-userland/electron-builder/commit/35f5f6e55762ffc377fcd5587a8cea8753184d50)]:
  - builder-util-runtime@9.3.3
  - builder-util@26.0.19
  - dmg-builder@26.0.19
  - electron-builder-squirrel-windows@26.0.19
  - electron-publish@26.0.19

## 26.0.18

### Patch Changes

- [#9194](https://github.com/electron-userland/electron-builder/pull/9194) [`fc7c5a0d`](https://github.com/electron-userland/electron-builder/commit/fc7c5a0d4c46d0c61f5c9f9c02412b3a3a97b423) Thanks [@sevenc-nanashi](https://github.com/sevenc-nanashi)! - feat: use jiti instead of config-file-ts for loading TypeScript config

- [#9100](https://github.com/electron-userland/electron-builder/pull/9100) [`e02b939b`](https://github.com/electron-userland/electron-builder/commit/e02b939bc6fc13dfdad3d4c63c86bc01aad618fd) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: upgrade fpm and corresponding portable ruby bundle to resolve build issues on macos

- [#9166](https://github.com/electron-userland/electron-builder/pull/9166) [`61aa8557`](https://github.com/electron-userland/electron-builder/commit/61aa8557dcab97a516ef2abd8bdadab5eb662879) Thanks [@panther7](https://github.com/panther7)! - feat(nsis): added supports for uninstall components page

- [#9183](https://github.com/electron-userland/electron-builder/pull/9183) [`309f1dca`](https://github.com/electron-userland/electron-builder/commit/309f1dcacb11231ac8cc2485a286f2ac63bfa085) Thanks [@panther7](https://github.com/panther7)! - feat(nsis): added translation for 'closing app'

- Updated dependencies [[`a2fbc8b6`](https://github.com/electron-userland/electron-builder/commit/a2fbc8b6666fc58fb7cf1a6fa607695bb3d29a04)]:
  - dmg-builder@26.0.18
  - electron-builder-squirrel-windows@26.0.18

## 26.0.17

### Patch Changes

- [#9162](https://github.com/electron-userland/electron-builder/pull/9162) [`0b17b351`](https://github.com/electron-userland/electron-builder/commit/0b17b351cae84f3360cc8265fc452650c2c71ac3) Thanks [@Galkon](https://github.com/Galkon)! - fix: update minimatch to ^10.0.3 to fix downstream issue

- [#9026](https://github.com/electron-userland/electron-builder/pull/9026) [`e56977b5`](https://github.com/electron-userland/electron-builder/commit/e56977b5c6da25e4d797fd6cb40ea8ca52464fd3) Thanks [@Almighty-Alpaca](https://github.com/Almighty-Alpaca)! - fix: don't assume commands end with .cmd on Windows by leveraging `which` package

- [#9151](https://github.com/electron-userland/electron-builder/pull/9151) [`b960d2fa`](https://github.com/electron-userland/electron-builder/commit/b960d2fa3012230d8f91b4415641779846ee187a) Thanks [@mmaietta](https://github.com/mmaietta)! - refactor: enabling `getBin` to accept a different repo as a download source (useful for testing)

- [#9142](https://github.com/electron-userland/electron-builder/pull/9142) [`3128991a`](https://github.com/electron-userland/electron-builder/commit/3128991a1b0057e9a98903ff379022954da28135) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: adding additional docs to signAndEditExecutable for windows

- [#9145](https://github.com/electron-userland/electron-builder/pull/9145) [`2d014a86`](https://github.com/electron-userland/electron-builder/commit/2d014a86050eee16e4092cfce40a1a6e9c9ee474) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: add additional error stack trace to error message

- [#9157](https://github.com/electron-userland/electron-builder/pull/9157) [`092d398a`](https://github.com/electron-userland/electron-builder/commit/092d398a66057f411fe97fc3450de03bca6033d8) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: electronDist when specified a path to an unpacked electron dir

- [#9119](https://github.com/electron-userland/electron-builder/pull/9119) [`73696c6d`](https://github.com/electron-userland/electron-builder/commit/73696c6da6ea167a571af1226d6e82e94f3459b7) Thanks [@mtdvlpr](https://github.com/mtdvlpr)! - feat(nsis): add support for more Windows Installer options

- Updated dependencies [[`a6be444c`](https://github.com/electron-userland/electron-builder/commit/a6be444c90e59bbe92c53e94d7a5070f1399651f), [`3128991a`](https://github.com/electron-userland/electron-builder/commit/3128991a1b0057e9a98903ff379022954da28135), [`2c361819`](https://github.com/electron-userland/electron-builder/commit/2c3618195efe97ab04f99ba70fcbbfbdbc24d20c)]:
  - builder-util@26.0.17
  - dmg-builder@26.0.17
  - electron-builder-squirrel-windows@26.0.17
  - electron-publish@26.0.17

## 26.0.16

### Patch Changes

- [#9122](https://github.com/electron-userland/electron-builder/pull/9122) [`65de8564`](https://github.com/electron-userland/electron-builder/commit/65de8564f23536805b27ad36eec0b6574b682402) Thanks [@mmaietta](https://github.com/mmaietta)! - test: adding helper function to packageMetadata to accept a relative file:// uri dependency

- [#9117](https://github.com/electron-userland/electron-builder/pull/9117) [`b62737d8`](https://github.com/electron-userland/electron-builder/commit/b62737d8c4528c04c78a490cc4dca8cdadbeaaac) Thanks [@talentlessguy](https://github.com/talentlessguy)! - chore(deps): replace `is-ci` with `ci-info`

- [#9126](https://github.com/electron-userland/electron-builder/pull/9126) [`9272cf33`](https://github.com/electron-userland/electron-builder/commit/9272cf33a8e3b788979010706e9c564e954a2ee7) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow custom electron zip name to be provided when unpacking a provided electronDist

- [#9068](https://github.com/electron-userland/electron-builder/pull/9068) [`59fdaa9f`](https://github.com/electron-userland/electron-builder/commit/59fdaa9f3420f253c735690091169577112793b7) Thanks [@hbcraft](https://github.com/hbcraft)! - fix(linux): productName should be used as the default value when executableName is not set. (#8766)

- Updated dependencies [[`b62737d8`](https://github.com/electron-userland/electron-builder/commit/b62737d8c4528c04c78a490cc4dca8cdadbeaaac), [`bacc6b44`](https://github.com/electron-userland/electron-builder/commit/bacc6b44cce1134d6d8ea1b605f0340a50095018), [`9358b00b`](https://github.com/electron-userland/electron-builder/commit/9358b00b3985dd65a2c89b65a4c097653e9aebb2)]:
  - builder-util@26.0.16
  - dmg-builder@26.0.16
  - electron-builder-squirrel-windows@26.0.16
  - electron-publish@26.0.16

## 26.0.15

### Patch Changes

- [#9067](https://github.com/electron-userland/electron-builder/pull/9067) [`312938d8`](https://github.com/electron-userland/electron-builder/commit/312938d8519a29992e75e1f544c41ca50ae591e3) Thanks [@beyondkmp](https://github.com/beyondkmp)! - refactor: update package manager detection and improve type handling

- [#9082](https://github.com/electron-userland/electron-builder/pull/9082) [`6f3aec81`](https://github.com/electron-userland/electron-builder/commit/6f3aec8106be0d365e59923410c1eb55cd0328d1) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency @electron/universal to v2.0.2

- [#9038](https://github.com/electron-userland/electron-builder/pull/9038) [`d97e7eb2`](https://github.com/electron-userland/electron-builder/commit/d97e7eb20d6cdf53f7fd75d51818de3cf65e011a) Thanks [@beyondkmp](https://github.com/beyondkmp)! - refactor: improve resource directory handling for macOS

- [#9083](https://github.com/electron-userland/electron-builder/pull/9083) [`0ce7b90e`](https://github.com/electron-userland/electron-builder/commit/0ce7b90e5eec0cf3049e2b3957b4d076fbdd615d) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency @electron/osx-sign to v1.3.3

- Updated dependencies []:
  - dmg-builder@26.0.15
  - electron-builder-squirrel-windows@26.0.15

## 26.0.14

### Patch Changes

- [#9032](https://github.com/electron-userland/electron-builder/pull/9032) [`3d65267a`](https://github.com/electron-userland/electron-builder/commit/3d65267a6c53ca824f70e5b0f5d8f4ba8be38237) Thanks [@indutny-signal](https://github.com/indutny-signal)! - Add customNsisResources override to nsis options

- [#9061](https://github.com/electron-userland/electron-builder/pull/9061) [`5545e132`](https://github.com/electron-userland/electron-builder/commit/5545e1325457bf4c493166faaf533528d336e76f) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: migrate fpm packaging from app builder

- [#9034](https://github.com/electron-userland/electron-builder/pull/9034) [`80fbf5a6`](https://github.com/electron-userland/electron-builder/commit/80fbf5a6d8f308415469d4ee96a954932e6f19b7) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: add buildUniversalInstaller option to NSIS portable configuration

- [#8995](https://github.com/electron-userland/electron-builder/pull/8995) [`524fb6e0`](https://github.com/electron-userland/electron-builder/commit/524fb6e042446f741eaf77a8eb65485074186b96) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(asar): use streaming API for `electron/asar` for constructing asar package

- Updated dependencies []:
  - dmg-builder@26.0.14
  - electron-builder-squirrel-windows@26.0.14

## 26.0.13

### Patch Changes

- [#9019](https://github.com/electron-userland/electron-builder/pull/9019) [`33bd6706`](https://github.com/electron-userland/electron-builder/commit/33bd67061235ae1067a8f6185d108b744388f2e3) Thanks [@beyondkmp](https://github.com/beyondkmp)! - chore(deps): bump @electron/rebuild to 3.7.1

- [#9022](https://github.com/electron-userland/electron-builder/pull/9022) [`1397775c`](https://github.com/electron-userland/electron-builder/commit/1397775c3bbde974468ab639866c7434960cbc81) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): updating electron/rebuild to latest 3.7.2

- [#9010](https://github.com/electron-userland/electron-builder/pull/9010) [`8bd1a10a`](https://github.com/electron-userland/electron-builder/commit/8bd1a10a2dcdee080e3b5a0359453d5d34b3ffbf) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: remove implicit dependencies handling

- [#8962](https://github.com/electron-userland/electron-builder/pull/8962) [`106640dd`](https://github.com/electron-userland/electron-builder/commit/106640dd42a3db08bfbe3a3a32fe333e93ba5c10) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(refactor): enable parallel packaging of archs and targets with `concurrency` config prop

- [#8987](https://github.com/electron-userland/electron-builder/pull/8987) [`9fb2895c`](https://github.com/electron-userland/electron-builder/commit/9fb2895cd008ea6fc6210078decabc15a5c0144a) Thanks [@danewilson](https://github.com/danewilson)! - fix: malformed `Files` param when using Azure Trusted Signing

- [#9013](https://github.com/electron-userland/electron-builder/pull/9013) [`c223866e`](https://github.com/electron-userland/electron-builder/commit/c223866e366ef1aeeefec0d1a61a14b3d526f23e) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: dependency path is undefined

- [#9007](https://github.com/electron-userland/electron-builder/pull/9007) [`bff46ec4`](https://github.com/electron-userland/electron-builder/commit/bff46ec41c4a7715cc06f7dfd6ff95f8e4bbe869) Thanks [@kthchew](https://github.com/kthchew)! - fix(mac): allow ad-hoc identities for codesigning

- [#9018](https://github.com/electron-userland/electron-builder/pull/9018) [`a2f7f735`](https://github.com/electron-userland/electron-builder/commit/a2f7f7350be2379c4917417c92ece5a6ab241708) Thanks [@gtluszcz](https://github.com/gtluszcz)! - Add information how to use electron-publish s3 with credentials stored in ~/.aws/config file.

- Updated dependencies [[`106640dd`](https://github.com/electron-userland/electron-builder/commit/106640dd42a3db08bfbe3a3a32fe333e93ba5c10), [`a2f7f735`](https://github.com/electron-userland/electron-builder/commit/a2f7f7350be2379c4917417c92ece5a6ab241708)]:
  - builder-util@26.0.13
  - dmg-builder@26.0.13
  - electron-builder-squirrel-windows@26.0.13
  - builder-util-runtime@9.3.2
  - electron-publish@26.0.13

## 26.0.12

### Patch Changes

- [#8968](https://github.com/electron-userland/electron-builder/pull/8968) [`2d25ec8c`](https://github.com/electron-userland/electron-builder/commit/2d25ec8ca9ff6dfc634323b7592335b0631f4e47) Thanks [@t3chguy](https://github.com/t3chguy)! - chore(docs): Fix typo in `SquirrelWindowsOptions`

- [#8947](https://github.com/electron-userland/electron-builder/pull/8947) [`7ba4fea9`](https://github.com/electron-userland/electron-builder/commit/7ba4fea95825650f02749949632b351c75d3019a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: support `mas` packages for flipping fuses

- [#8958](https://github.com/electron-userland/electron-builder/pull/8958) [`81e0c472`](https://github.com/electron-userland/electron-builder/commit/81e0c472fe2691b716aba5428dedc5da1c57e773) Thanks [@beyondkmp](https://github.com/beyondkmp)! - optimize workspace package resolution in dependency tree

- [#8979](https://github.com/electron-userland/electron-builder/pull/8979) [`f24a2ce0`](https://github.com/electron-userland/electron-builder/commit/f24a2ce05cfbc88b79c1d743d13c898d70be99df) Thanks [@teamchong](https://github.com/teamchong)! - Fix: Azure trust signing fails with spaces in parameters

- [#8957](https://github.com/electron-userland/electron-builder/pull/8957) [`ad151b9d`](https://github.com/electron-userland/electron-builder/commit/ad151b9dbefa746514dd15471e5ef8bf5eed1d9b) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix: pnpm collection of optional dependencies

- Updated dependencies []:
  - dmg-builder@26.0.12
  - electron-builder-squirrel-windows@26.0.12

## 26.0.11

### Patch Changes

- [#8941](https://github.com/electron-userland/electron-builder/pull/8941) [`14b96dfc`](https://github.com/electron-userland/electron-builder/commit/14b96dfcbb7e4fd114169c35b50932bf5777fcf1) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: find cwd using getProjectRootPath for detecting package manager

- [#8928](https://github.com/electron-userland/electron-builder/pull/8928) [`70d7c855`](https://github.com/electron-userland/electron-builder/commit/70d7c855360eb66b429f67a976709a52ce193a59) Thanks [@rotu](https://github.com/rotu)! - chore(docs): Document that detectUpdateChannel doesn't work when publishing to github

- [#8932](https://github.com/electron-userland/electron-builder/pull/8932) [`e1ea62b0`](https://github.com/electron-userland/electron-builder/commit/e1ea62b0029c4adca20196ef060948777caeac37) Thanks [@gaaf](https://github.com/gaaf)! - fix: `after-install.tpl`: Detect if apparmor is enabled instead of just file-exists check

- Updated dependencies [[`53a81939`](https://github.com/electron-userland/electron-builder/commit/53a81939b8c46061027ab36d8f9114c35b250a7e)]:
  - builder-util@26.0.11
  - dmg-builder@26.0.11
  - electron-builder-squirrel-windows@26.0.11
  - electron-publish@26.0.11

## 26.0.10

### Patch Changes

- [#8890](https://github.com/electron-userland/electron-builder/pull/8890) [`3ce33edb`](https://github.com/electron-userland/electron-builder/commit/3ce33edbe0c809a8a3834577a8df41ba58ae9003) Thanks [@beyondkmp](https://github.com/beyondkmp)! - chore: replace the plist functionality in app-builder-bin with plist

- [#8926](https://github.com/electron-userland/electron-builder/pull/8926) [`3caab3c4`](https://github.com/electron-userland/electron-builder/commit/3caab3c4226a73ab458ac5a315aff160c5500b94) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: fix custom publisher check and throw error if not found

- [#8915](https://github.com/electron-userland/electron-builder/pull/8915) [`8903c5df`](https://github.com/electron-userland/electron-builder/commit/8903c5df046b74411f3b1fa958cef9a5955d01ef) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: improve atomicRMDir function in NSIS uninstaller

- Updated dependencies []:
  - dmg-builder@26.0.10
  - electron-builder-squirrel-windows@26.0.10

## 26.0.9

### Patch Changes

- [#8895](https://github.com/electron-userland/electron-builder/pull/8895) [`22da6442`](https://github.com/electron-userland/electron-builder/commit/22da64425182456eb4d1243138dde27c80d6adac) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: remove Promise ability from AsyncEventEmitter as it's impossible to filter listeners by without being async

- [#8885](https://github.com/electron-userland/electron-builder/pull/8885) [`4cc475ed`](https://github.com/electron-userland/electron-builder/commit/4cc475ed214861b99075d4639c92686803420174) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: `node-linker=hoisted` fallback to utilize Npm module collector

- [#8908](https://github.com/electron-userland/electron-builder/pull/8908) [`62029b08`](https://github.com/electron-userland/electron-builder/commit/62029b08c10a6b12d8ef30bf57ae61a877f297f4) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: when using osx-sign, specifically pass in identity name instead of hash

- [#8896](https://github.com/electron-userland/electron-builder/pull/8896) [`67b6f71f`](https://github.com/electron-userland/electron-builder/commit/67b6f71f85798dba4ce51dfb2cd012e04cd391db) Thanks [@BrandonXLF](https://github.com/BrandonXLF)! - fix: allow publishing to Snap Store to be disabled with snap specific publish options

- [#8899](https://github.com/electron-userland/electron-builder/pull/8899) [`69184315`](https://github.com/electron-userland/electron-builder/commit/6918431560c6c4621e0dccf72b461872b74462ac) Thanks [@mmaietta](https://github.com/mmaietta)! - test: adding fixtures for lockfiles to support `--frozen-lockfile` (yarn, pnpm) and `ci` (npm)

- Updated dependencies []:
  - dmg-builder@26.0.9
  - electron-builder-squirrel-windows@26.0.9

## 26.0.8

### Patch Changes

- [#8872](https://github.com/electron-userland/electron-builder/pull/8872) [`7f6c3fea`](https://github.com/electron-userland/electron-builder/commit/7f6c3fea6fea8cffa00a43413f5335097aca94b0) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor node module collector, extract explicit `DependencyTree`, update types to be generic and respective to `npm list` vs `pnpm list` dependency trees

- [#8868](https://github.com/electron-userland/electron-builder/pull/8868) [`48c9f88b`](https://github.com/electron-userland/electron-builder/commit/48c9f88b185cbc4a52926e6e10791bf293ecda6f) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow usage of .cjs, .mjs, and type=module custom/generic publishers

- [#8872](https://github.com/electron-userland/electron-builder/pull/8872) [`7f6c3fea`](https://github.com/electron-userland/electron-builder/commit/7f6c3fea6fea8cffa00a43413f5335097aca94b0) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor node module collector to reduce recursion, extract explicit DependencyTree, update types

- Updated dependencies []:
  - dmg-builder@26.0.8
  - electron-builder-squirrel-windows@26.0.8

## 26.0.7

### Patch Changes

- [#8864](https://github.com/electron-userland/electron-builder/pull/8864) [`3fe27d77`](https://github.com/electron-userland/electron-builder/commit/3fe27d77587a05a7d568b3b21f1df8f0a1650c92) Thanks [@beyondkmp](https://github.com/beyondkmp)! - Detected circular dependencies and add debug logs for nodeModulesCollector, and refactored YarnNodeModulesCollector to extend NpmNodeModulesCollector.

- Updated dependencies [[`bee179b3`](https://github.com/electron-userland/electron-builder/commit/bee179b3cf8163041d280ed8dc5a5ce4f27786c6), [`c12f86f2`](https://github.com/electron-userland/electron-builder/commit/c12f86f2e254809e70d1f60d89cf9b7264278083)]:
  - electron-builder-squirrel-windows@26.0.7
  - builder-util@26.0.7
  - dmg-builder@26.0.7
  - electron-publish@26.0.7

## 26.0.6

### Patch Changes

- [#8843](https://github.com/electron-userland/electron-builder/pull/8843) [`7fc78460`](https://github.com/electron-userland/electron-builder/commit/7fc784603d580fc6dc183e02118734ea4ffeb257) Thanks [@fiesh](https://github.com/fiesh)! - fix: Only update AppArmor profile if not chroot'ed

- [#8851](https://github.com/electron-userland/electron-builder/pull/8851) [`0f2c9637`](https://github.com/electron-userland/electron-builder/commit/0f2c96379143e3dde960ed45bb3e1b74449540f1) Thanks [@beyondkmp](https://github.com/beyondkmp)! - Fix the issue of the missing ms package

- Updated dependencies []:
  - dmg-builder@26.0.6
  - electron-builder-squirrel-windows@26.0.6

## 26.0.5

### Patch Changes

- [#8845](https://github.com/electron-userland/electron-builder/pull/8845) [`53ee6c6c`](https://github.com/electron-userland/electron-builder/commit/53ee6c6c498a4cc4e64d580c4ec6564137060eae) Thanks [@beyondkmp](https://github.com/beyondkmp)! - delete peerDepenencies when collecting node modules

- Updated dependencies []:
  - dmg-builder@26.0.5
  - electron-builder-squirrel-windows@26.0.5

## 26.0.4

### Patch Changes

- [#8839](https://github.com/electron-userland/electron-builder/pull/8839) [`8b059ad3`](https://github.com/electron-userland/electron-builder/commit/8b059ad3baad440acb0994b2c52f22ea0f1d987f) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: switch app-builder-bin to node-module-collector to get all production node modules

- Updated dependencies [[`8b059ad3`](https://github.com/electron-userland/electron-builder/commit/8b059ad3baad440acb0994b2c52f22ea0f1d987f)]:
  - builder-util@26.0.4
  - dmg-builder@26.0.4
  - electron-builder-squirrel-windows@26.0.4
  - electron-publish@26.0.4

## 26.0.3

### Patch Changes

- [#8344](https://github.com/electron-userland/electron-builder/pull/8344) [`27b2ba81`](https://github.com/electron-userland/electron-builder/commit/27b2ba8129f0e9ad102ca3120c7d7a0f9d29b8eb) Thanks [@beyondkmp](https://github.com/beyondkmp)! - use electron-winstaller instead of self module

- [#8834](https://github.com/electron-userland/electron-builder/pull/8834) [`6261c9a0`](https://github.com/electron-userland/electron-builder/commit/6261c9a038ecd73c55ac3909825d5d3d7fa43664) Thanks [@dominhhai](https://github.com/dominhhai)! - feat(pkg): support notarizing pkg for macos archives

- Updated dependencies [[`27b2ba81`](https://github.com/electron-userland/electron-builder/commit/27b2ba8129f0e9ad102ca3120c7d7a0f9d29b8eb)]:
  - electron-builder-squirrel-windows@26.0.3
  - dmg-builder@26.0.3

## 26.0.2

### Patch Changes

- [#8785](https://github.com/electron-userland/electron-builder/pull/8785) [`b3adf480`](https://github.com/electron-userland/electron-builder/commit/b3adf4800b4ed240bb21a6a0a6ccdd57670e5d26) Thanks [@lamawithonel](https://github.com/lamawithonel)! - feat: Allow users to pass a custom electrons headers URL via env var

- [#8767](https://github.com/electron-userland/electron-builder/pull/8767) [`f45a09ee`](https://github.com/electron-userland/electron-builder/commit/f45a09eeeb9d2fb5c4a45bd7bf3990c4acb3c538) Thanks [@dominhhai](https://github.com/dominhhai)! - feat(pkg): support extra component packages (`.pkg`) for macos archives

- [#8833](https://github.com/electron-userland/electron-builder/pull/8833) [`f5af99ac`](https://github.com/electron-userland/electron-builder/commit/f5af99ac87ef585a7f7ba548d3fb92811f845ba3) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: upgrading TrustedSigning module and setting it as minimum version instead of required

- [#8830](https://github.com/electron-userland/electron-builder/pull/8830) [`44603f2f`](https://github.com/electron-userland/electron-builder/commit/44603f2f3cc0e00e1c2c2420c7d440d587f8feca) Thanks [@Julusian](https://github.com/Julusian)! - fix: handle yarn berry patch format in electron-updater version check

- Updated dependencies []:
  - dmg-builder@26.0.2
  - electron-builder-squirrel-windows@26.0.2

## 26.0.1

### Patch Changes

- [#8815](https://github.com/electron-userland/electron-builder/pull/8815) [`8e7811d1`](https://github.com/electron-userland/electron-builder/commit/8e7811d18de3acb39ce9253cf2cd9afa4e23f99c) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: "organize imports" + change `ObjectMap` => `Record` for non-external properties (i.e. things that don't get processed for `scheme.json`)

- [#8813](https://github.com/electron-userland/electron-builder/pull/8813) [`07429661`](https://github.com/electron-userland/electron-builder/commit/07429661c0da2248cec5b92eb03390ae19266328) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: extract common `undefined | null` to reuse current (unexported) type `Nullish`. Expose `FileMatcher` instead of `@internal` flag

- [#8810](https://github.com/electron-userland/electron-builder/pull/8810) [`62997b08`](https://github.com/electron-userland/electron-builder/commit/62997b087065650d263581fa17a2c0531039fcd9) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: migrate from BluebirdPromise to vanilla Promise. use `tiny-async-pool` for setting concurrency limit

- Updated dependencies [[`8e7811d1`](https://github.com/electron-userland/electron-builder/commit/8e7811d18de3acb39ce9253cf2cd9afa4e23f99c), [`07429661`](https://github.com/electron-userland/electron-builder/commit/07429661c0da2248cec5b92eb03390ae19266328), [`62997b08`](https://github.com/electron-userland/electron-builder/commit/62997b087065650d263581fa17a2c0531039fcd9)]:
  - builder-util@26.0.1
  - builder-util-runtime@9.3.1
  - dmg-builder@26.0.1
  - electron-builder-squirrel-windows@26.0.1
  - electron-publish@26.0.1

## 26.0.0

### Major Changes

- [#8582](https://github.com/electron-userland/electron-builder/pull/8582) [`6a9597b4`](https://github.com/electron-userland/electron-builder/commit/6a9597b4d739744fd9211fc07f55bb34211c7626) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: remove deprecated fields from `winOptions` and `macOptions`

  For `winOptions` signing configuration, it has been moved to `win.signtoolOptions` in order to support `azureOptions` as a separate field and avoid bloating `win` configuration object
  For `macOptions`, notarize options has been deprecated in favor of env vars for quite some time. Env vars are much more secure

- [#8572](https://github.com/electron-userland/electron-builder/pull/8572) [`0dbe357a`](https://github.com/electron-userland/electron-builder/commit/0dbe357ac5b4f3c51d9a6e9d7bbf0b1f142b5746) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: allowing additional entries in .desktop file, such as `[Desktop Actions <actionName>]`. Requires changing configuration `desktop` property to object to be more extensible in the future

- [#8562](https://github.com/electron-userland/electron-builder/pull/8562) [`b8185d48`](https://github.com/electron-userland/electron-builder/commit/b8185d48a75e65932196700e28bf71613dd141b4) Thanks [@beyondkmp](https://github.com/beyondkmp)! - support including node_modules in other subdirectories

### Minor Changes

- [#8609](https://github.com/electron-userland/electron-builder/pull/8609) [`d672b04b`](https://github.com/electron-userland/electron-builder/commit/d672b04b4746170c07bc39b7b049ab0c584e7a19) Thanks [@iongion](https://github.com/iongion)! - feat: support completely custom AppxManifest.xml

- [#8607](https://github.com/electron-userland/electron-builder/pull/8607) [`f123628c`](https://github.com/electron-userland/electron-builder/commit/f123628ce400b5e65d0e4f0966e5cc65a1f3b8a5) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: allow disabling of building a universal windows installer

- [#8711](https://github.com/electron-userland/electron-builder/pull/8711) [`6f0fb8e4`](https://github.com/electron-userland/electron-builder/commit/6f0fb8e44f035bcd6ff0d6f234b38c20fde066af) Thanks [@hrueger](https://github.com/hrueger)! - Add `host` property to support self-hosted Keygen instances

- [#8636](https://github.com/electron-userland/electron-builder/pull/8636) [`88cc0b06`](https://github.com/electron-userland/electron-builder/commit/88cc0b06dba22139721fd1e04f6a1cf2d447edbd) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add support for AppArmor with template profile and configuration property

- [#8570](https://github.com/electron-userland/electron-builder/pull/8570) [`c8484305`](https://github.com/electron-userland/electron-builder/commit/c84843053a8f9e0b6af14c6b2ed33c5f82d495b3) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: migrate to official `electron/asar` packaging

- [#8525](https://github.com/electron-userland/electron-builder/pull/8525) [`13f55a3e`](https://github.com/electron-userland/electron-builder/commit/13f55a3ef070d946f5d80dd412a557bd38c98424) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: migrate `electronDist` to be an electron-builder `Hook`

- [#8588](https://github.com/electron-userland/electron-builder/pull/8588) [`8434e10d`](https://github.com/electron-userland/electron-builder/commit/8434e10dad0893ca11c5f3a17a70470065f96fa0) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: adding integration with @electron/fuses

- [#8787](https://github.com/electron-userland/electron-builder/pull/8787) [`cdf18d9a`](https://github.com/electron-userland/electron-builder/commit/cdf18d9a0f65068e179e43152699c366c4c29467) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add `pwsh` detection to enable azure trusted signing within docker image

- [#8394](https://github.com/electron-userland/electron-builder/pull/8394) [`ae9221d9`](https://github.com/electron-userland/electron-builder/commit/ae9221d947c2dedff7b655ddafceb9746f9f4460) Thanks [@xyloflake](https://github.com/xyloflake)! - feat: Implement autoupdates for pacman

### Patch Changes

- [#8645](https://github.com/electron-userland/electron-builder/pull/8645) [`f4d40f91`](https://github.com/electron-userland/electron-builder/commit/f4d40f91f1511fc55cbef7c9e7edfddaf6ab67bc) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: smart unpack for local module with dll

- [#8762](https://github.com/electron-userland/electron-builder/pull/8762) [`c4f54977`](https://github.com/electron-userland/electron-builder/commit/c4f54977045ad3f6f7637004f632c37bfb41e79a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: update @electron/asar to 3.2.18 to resolve signing issue with framework symlinks

- [#8650](https://github.com/electron-userland/electron-builder/pull/8650) [`f84a0831`](https://github.com/electron-userland/electron-builder/commit/f84a0831d1d02b782ad07d4f7feff79d96dd45ec) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): add required `publisherName` field to Azure Trusted Signing

- [#8573](https://github.com/electron-userland/electron-builder/pull/8573) [`1fee87a2`](https://github.com/electron-userland/electron-builder/commit/1fee87a20e1bca88f185967ca540d60177e13653) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update ejs to v3.1.10

- [#8799](https://github.com/electron-userland/electron-builder/pull/8799) [`45a402b9`](https://github.com/electron-userland/electron-builder/commit/45a402b9786bcb8e71bfc12c9498552f597653ec) Thanks [@t3chguy](https://github.com/t3chguy)! - fix(mac): only fuse macOS universal builds on the combined universal package

- [#8671](https://github.com/electron-userland/electron-builder/pull/8671) [`a4505a37`](https://github.com/electron-userland/electron-builder/commit/a4505a3785c17fc1aaaeaa91ba2653787219d74a) Thanks [@beyondkmp](https://github.com/beyondkmp)! - chore(deps): update electron/asar to 3.2.17

- [#8596](https://github.com/electron-userland/electron-builder/pull/8596) [`e0b0e351`](https://github.com/electron-userland/electron-builder/commit/e0b0e351baecc29e08d9f7d90f4699150b229416) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor files for publishing to electron-publish

- [#8653](https://github.com/electron-userland/electron-builder/pull/8653) [`796e1a07`](https://github.com/electron-userland/electron-builder/commit/796e1a072a2bbe97ced6f4be05325c704fc04b7f) Thanks [@IsaacAderogba](https://github.com/IsaacAderogba)! - fix: cscIKeyPassword must support empty string arguments

- [#8627](https://github.com/electron-userland/electron-builder/pull/8627) [`2a3195d9`](https://github.com/electron-userland/electron-builder/commit/2a3195d99f42e9b4f70e5719525db046a327aeb7) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add rfc3161 timestamp entry as default for azure signing to resolve Windows Defender alert

- [#8725](https://github.com/electron-userland/electron-builder/pull/8725) [`ccbf0a5b`](https://github.com/electron-userland/electron-builder/commit/ccbf0a5be38e1d8e405ed9d2bc9f3b2755548182) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: electron-builder fails when list of node_modules files is too big to pass in a glob

- [#8661](https://github.com/electron-userland/electron-builder/pull/8661) [`6a294c97`](https://github.com/electron-userland/electron-builder/commit/6a294c9725f30cf1b6151363a32b9d1395b0122e) Thanks [@t3chguy](https://github.com/t3chguy)! - chore: remove stale handler for `extend-info` in electronMac plist creation

- [#8577](https://github.com/electron-userland/electron-builder/pull/8577) [`e9eef0c1`](https://github.com/electron-userland/electron-builder/commit/e9eef0c1c7f73a5edfe3026f044c6278641077cb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add additional default exclusions to copy logic

- [#8566](https://github.com/electron-userland/electron-builder/pull/8566) [`e45fecf0`](https://github.com/electron-userland/electron-builder/commit/e45fecf04d1ba758ed524391a1fc161e5c57d305) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: change signing warning message to debug

- [#8576](https://github.com/electron-userland/electron-builder/pull/8576) [`3eab7143`](https://github.com/electron-userland/electron-builder/commit/3eab7143d74262caace81ea05e97617d07daf336) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: packages in the workspace not being under node_modules

- [#8691](https://github.com/electron-userland/electron-builder/pull/8691) [`5a9141f6`](https://github.com/electron-userland/electron-builder/commit/5a9141f60ac6d51a4b839b73271274bef5c6ca70) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(mac): add back logging of identity name and hash as opposed to just hash

- [#8805](https://github.com/electron-userland/electron-builder/pull/8805) [`c6d6b6e5`](https://github.com/electron-userland/electron-builder/commit/c6d6b6e57be2c042dc586ae13f1af38a8a19af41) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: ASAR files in extraResources are not included in integrity calculations

- [#8575](https://github.com/electron-userland/electron-builder/pull/8575) [`dfa35c32`](https://github.com/electron-userland/electron-builder/commit/dfa35c321f6e68c6a102ddc49aa64985fb11d396) Thanks [@doctolivier](https://github.com/doctolivier)! - chore(deps): update @electron/rebuild to v3.7.0

- [#8637](https://github.com/electron-userland/electron-builder/pull/8637) [`667ab2f8`](https://github.com/electron-userland/electron-builder/commit/667ab2f8d5d635b5ab03cd5de06561403135a7f6) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: migrate default recommends and default depends for fpm from app-builder-bin to JS code

- [#8727](https://github.com/electron-userland/electron-builder/pull/8727) [`7268c2ee`](https://github.com/electron-userland/electron-builder/commit/7268c2eea3f4a5b5d4f88283585797ce5c41de1c) Thanks [@NoahAndrews](https://github.com/NoahAndrews)! - chore: Rename `vmRequired` variable to `useVmIfNotOnWin`

- [#8714](https://github.com/electron-userland/electron-builder/pull/8714) [`66334502`](https://github.com/electron-userland/electron-builder/commit/66334502a50d1decb15eb3ac3bdcd197b3721036) Thanks [@kttmv](https://github.com/kttmv)! - chore: Remove informal Russian messages in the NSIS installer

- [#8606](https://github.com/electron-userland/electron-builder/pull/8606) [`a0e635c1`](https://github.com/electron-userland/electron-builder/commit/a0e635c183633c291fd2e0a0e8c9a1c6b8e085a0) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add quotes to surround file path during azure signing to handle files with spaces

- [#8603](https://github.com/electron-userland/electron-builder/pull/8603) [`712a8bce`](https://github.com/electron-userland/electron-builder/commit/712a8bce56331cd89df270f182fa27bf365e985b) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: checking relative path without separator as that doesn't work on Windows

- [#8639](https://github.com/electron-userland/electron-builder/pull/8639) [`28006623`](https://github.com/electron-userland/electron-builder/commit/28006623a1a344007e283cdc65ce1a81f42a136d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor electron dist logic to avoid unnecessary console logs

- [#8715](https://github.com/electron-userland/electron-builder/pull/8715) [`4c394d54`](https://github.com/electron-userland/electron-builder/commit/4c394d54689f03bbca54a083c7e126d9c83e6ed7) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: does not work with NPM workspaces

- [#8654](https://github.com/electron-userland/electron-builder/pull/8654) [`9e11358f`](https://github.com/electron-userland/electron-builder/commit/9e11358fc28249675cd7ec4f7037408cc18dfa8a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: check ResolvedFileSet src when verifying symlinks to be within project directory

- [#8632](https://github.com/electron-userland/electron-builder/pull/8632) [`645e2abd`](https://github.com/electron-userland/electron-builder/commit/645e2abd5ed604fe4f4d9475cf2cedf4fe78436c) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: only sign concurrently when using local signtool. azure can't be in parallel due to resources being locked during usage

- [#8601](https://github.com/electron-userland/electron-builder/pull/8601) [`215fc36b`](https://github.com/electron-userland/electron-builder/commit/215fc36b5e8d243ef5bc77d31eb8e30d0e8bca9d) Thanks [@mmaietta](https://github.com/mmaietta)! - Revert "fix(win): use appInfo description as primary entry for FileDescription" to resolve https://github.com/electron-userland/electron-builder/issues/8599

- [`a1ee0419`](https://github.com/electron-userland/electron-builder/commit/a1ee04191f12920585fea8fa648cd0c4b0ed0558) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: use FileCopier for copying files and queue creation of symlinks

- [#8689](https://github.com/electron-userland/electron-builder/pull/8689) [`1d7f87c1`](https://github.com/electron-userland/electron-builder/commit/1d7f87c1028fa94c9bb80c167bb1fb87cbc84817) Thanks [@Lemonexe](https://github.com/Lemonexe)! - fix(win): corrupt asar integrity file path on crossplatform build

- [#8749](https://github.com/electron-userland/electron-builder/pull/8749) [`ee2c6dc1`](https://github.com/electron-userland/electron-builder/commit/ee2c6dc133ed31fd82ad8fdf864651494c88fcf8) Thanks [@kethinov](https://github.com/kethinov)! - fix: typo in urls in tsdoc

- Updated dependencies [[`f4d40f91`](https://github.com/electron-userland/electron-builder/commit/f4d40f91f1511fc55cbef7c9e7edfddaf6ab67bc), [`633490cb`](https://github.com/electron-userland/electron-builder/commit/633490cb395c0af8027116b345500c58a7616964), [`e0b0e351`](https://github.com/electron-userland/electron-builder/commit/e0b0e351baecc29e08d9f7d90f4699150b229416), [`eacbbf59`](https://github.com/electron-userland/electron-builder/commit/eacbbf593f6ea01a92ffb41d8d28ee5e4e480ea1), [`6f0fb8e4`](https://github.com/electron-userland/electron-builder/commit/6f0fb8e44f035bcd6ff0d6f234b38c20fde066af), [`6a6bed46`](https://github.com/electron-userland/electron-builder/commit/6a6bed46c428b45105ada071a9cb89b5d4f93d9e), [`3eab7143`](https://github.com/electron-userland/electron-builder/commit/3eab7143d74262caace81ea05e97617d07daf336), [`a5558e33`](https://github.com/electron-userland/electron-builder/commit/a5558e3380fdde4806c4c29694d4fe70fd11423a), [`d4ea0d99`](https://github.com/electron-userland/electron-builder/commit/d4ea0d998d0fb3ea3a75ca8d39a69a2f3c710962), [`b8185d48`](https://github.com/electron-userland/electron-builder/commit/b8185d48a75e65932196700e28bf71613dd141b4), [`dcd91a1f`](https://github.com/electron-userland/electron-builder/commit/dcd91a1f79be5bde7bb418b0eaa83d03f11d41fe)]:
  - builder-util@26.0.0
  - dmg-builder@26.0.0
  - electron-builder-squirrel-windows@26.0.0
  - electron-publish@26.0.0
  - builder-util-runtime@9.3.0

## 26.0.0-alpha.11

### Patch Changes

- [#8799](https://github.com/electron-userland/electron-builder/pull/8799) [`45a402b9`](https://github.com/electron-userland/electron-builder/commit/45a402b9786bcb8e71bfc12c9498552f597653ec) Thanks [@t3chguy](https://github.com/t3chguy)! - fix(mac): only fuse macOS universal builds on the combined universal package

- [#8805](https://github.com/electron-userland/electron-builder/pull/8805) [`c6d6b6e5`](https://github.com/electron-userland/electron-builder/commit/c6d6b6e57be2c042dc586ae13f1af38a8a19af41) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: ASAR files in extraResources are not included in integrity calculations

- Updated dependencies []:
  - dmg-builder@26.0.0-alpha.11
  - electron-builder-squirrel-windows@26.0.0-alpha.11

## 26.0.0-alpha.10

### Minor Changes

- [#8787](https://github.com/electron-userland/electron-builder/pull/8787) [`cdf18d9a`](https://github.com/electron-userland/electron-builder/commit/cdf18d9a0f65068e179e43152699c366c4c29467) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add `pwsh` detection to enable azure trusted signing within docker image

### Patch Changes

- Updated dependencies [[`633490cb`](https://github.com/electron-userland/electron-builder/commit/633490cb395c0af8027116b345500c58a7616964), [`a5558e33`](https://github.com/electron-userland/electron-builder/commit/a5558e3380fdde4806c4c29694d4fe70fd11423a)]:
  - dmg-builder@26.0.0-alpha.10
  - builder-util@26.0.0-alpha.10
  - electron-builder-squirrel-windows@26.0.0-alpha.10
  - electron-publish@26.0.0-alpha.10

## 26.0.0-alpha.9

### Major Changes

- [#8582](https://github.com/electron-userland/electron-builder/pull/8582) [`6a9597b4`](https://github.com/electron-userland/electron-builder/commit/6a9597b4d739744fd9211fc07f55bb34211c7626) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: remove deprecated fields from `winOptions` and `macOptions`

  For `winOptions` signing configuration, it has been moved to `win.signtoolOptions` in order to support `azureOptions` as a separate field and avoid bloating `win` configuration object
  For `macOptions`, notarize options has been deprecated in favor of env vars for quite some time. Env vars are much more secure

### Minor Changes

- [#8609](https://github.com/electron-userland/electron-builder/pull/8609) [`d672b04b`](https://github.com/electron-userland/electron-builder/commit/d672b04b4746170c07bc39b7b049ab0c584e7a19) Thanks [@iongion](https://github.com/iongion)! - feat: support completely custom AppxManifest.xml

- [#8607](https://github.com/electron-userland/electron-builder/pull/8607) [`f123628c`](https://github.com/electron-userland/electron-builder/commit/f123628ce400b5e65d0e4f0966e5cc65a1f3b8a5) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: allow disabling of building a universal windows installer

### Patch Changes

- [#8762](https://github.com/electron-userland/electron-builder/pull/8762) [`c4f54977`](https://github.com/electron-userland/electron-builder/commit/c4f54977045ad3f6f7637004f632c37bfb41e79a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: update @electron/asar to 3.2.18 to resolve signing issue with framework symlinks

- [#8725](https://github.com/electron-userland/electron-builder/pull/8725) [`ccbf0a5b`](https://github.com/electron-userland/electron-builder/commit/ccbf0a5be38e1d8e405ed9d2bc9f3b2755548182) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: electron-builder fails when list of node_modules files is too big to pass in a glob

- [#8749](https://github.com/electron-userland/electron-builder/pull/8749) [`ee2c6dc1`](https://github.com/electron-userland/electron-builder/commit/ee2c6dc133ed31fd82ad8fdf864651494c88fcf8) Thanks [@kethinov](https://github.com/kethinov)! - fix: typo in urls in tsdoc

- Updated dependencies []:
  - dmg-builder@26.0.0-alpha.9
  - electron-builder-squirrel-windows@26.0.0-alpha.9

## 26.0.0-alpha.8

### Minor Changes

- [#8711](https://github.com/electron-userland/electron-builder/pull/8711) [`6f0fb8e4`](https://github.com/electron-userland/electron-builder/commit/6f0fb8e44f035bcd6ff0d6f234b38c20fde066af) Thanks [@hrueger](https://github.com/hrueger)! - Add `host` property to support self-hosted Keygen instances

### Patch Changes

- [#8661](https://github.com/electron-userland/electron-builder/pull/8661) [`6a294c97`](https://github.com/electron-userland/electron-builder/commit/6a294c9725f30cf1b6151363a32b9d1395b0122e) Thanks [@t3chguy](https://github.com/t3chguy)! - chore: remove stale handler for `extend-info` in electronMac plist creation

- [#8727](https://github.com/electron-userland/electron-builder/pull/8727) [`7268c2ee`](https://github.com/electron-userland/electron-builder/commit/7268c2eea3f4a5b5d4f88283585797ce5c41de1c) Thanks [@NoahAndrews](https://github.com/NoahAndrews)! - chore: Rename `vmRequired` variable to `useVmIfNotOnWin`

- [#8714](https://github.com/electron-userland/electron-builder/pull/8714) [`66334502`](https://github.com/electron-userland/electron-builder/commit/66334502a50d1decb15eb3ac3bdcd197b3721036) Thanks [@kttmv](https://github.com/kttmv)! - chore: Remove informal Russian messages in the NSIS installer

- [#8715](https://github.com/electron-userland/electron-builder/pull/8715) [`4c394d54`](https://github.com/electron-userland/electron-builder/commit/4c394d54689f03bbca54a083c7e126d9c83e6ed7) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: does not work with NPM workspaces

- Updated dependencies [[`eacbbf59`](https://github.com/electron-userland/electron-builder/commit/eacbbf593f6ea01a92ffb41d8d28ee5e4e480ea1), [`6f0fb8e4`](https://github.com/electron-userland/electron-builder/commit/6f0fb8e44f035bcd6ff0d6f234b38c20fde066af)]:
  - builder-util@26.0.0-alpha.8
  - builder-util-runtime@9.3.0-alpha.0
  - electron-publish@26.0.0-alpha.8
  - dmg-builder@26.0.0-alpha.8
  - electron-builder-squirrel-windows@26.0.0-alpha.8

## 26.0.0-alpha.7

### Patch Changes

- [#8645](https://github.com/electron-userland/electron-builder/pull/8645) [`f4d40f91`](https://github.com/electron-userland/electron-builder/commit/f4d40f91f1511fc55cbef7c9e7edfddaf6ab67bc) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: smart unpack for local module with dll

- [#8691](https://github.com/electron-userland/electron-builder/pull/8691) [`5a9141f6`](https://github.com/electron-userland/electron-builder/commit/5a9141f60ac6d51a4b839b73271274bef5c6ca70) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(mac): add back logging of identity name and hash as opposed to just hash

- [#8637](https://github.com/electron-userland/electron-builder/pull/8637) [`667ab2f8`](https://github.com/electron-userland/electron-builder/commit/667ab2f8d5d635b5ab03cd5de06561403135a7f6) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: migrate default recommends and default depends for fpm from app-builder-bin to JS code

- [#8689](https://github.com/electron-userland/electron-builder/pull/8689) [`1d7f87c1`](https://github.com/electron-userland/electron-builder/commit/1d7f87c1028fa94c9bb80c167bb1fb87cbc84817) Thanks [@Lemonexe](https://github.com/Lemonexe)! - fix(win): corrupt asar integrity file path on crossplatform build

- Updated dependencies [[`f4d40f91`](https://github.com/electron-userland/electron-builder/commit/f4d40f91f1511fc55cbef7c9e7edfddaf6ab67bc), [`6a6bed46`](https://github.com/electron-userland/electron-builder/commit/6a6bed46c428b45105ada071a9cb89b5d4f93d9e)]:
  - builder-util@26.0.0-alpha.7
  - dmg-builder@26.0.0-alpha.7
  - electron-builder-squirrel-windows@26.0.0-alpha.7
  - electron-publish@26.0.0-alpha.7

## 26.0.0-alpha.6

### Minor Changes

- [#8636](https://github.com/electron-userland/electron-builder/pull/8636) [`88cc0b06`](https://github.com/electron-userland/electron-builder/commit/88cc0b06dba22139721fd1e04f6a1cf2d447edbd) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add support for AppArmor with template profile and configuration property

### Patch Changes

- [#8671](https://github.com/electron-userland/electron-builder/pull/8671) [`a4505a37`](https://github.com/electron-userland/electron-builder/commit/a4505a3785c17fc1aaaeaa91ba2653787219d74a) Thanks [@beyondkmp](https://github.com/beyondkmp)! - chore(deps): update electron/asar to 3.2.17

- [`a1ee0419`](https://github.com/electron-userland/electron-builder/commit/a1ee04191f12920585fea8fa648cd0c4b0ed0558) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: use FileCopier for copying files and queue creation of symlinks

- Updated dependencies []:
  - dmg-builder@26.0.0-alpha.6
  - electron-builder-squirrel-windows@26.0.0-alpha.6

## 26.0.0-alpha.5

### Patch Changes

- [#8650](https://github.com/electron-userland/electron-builder/pull/8650) [`f84a0831`](https://github.com/electron-userland/electron-builder/commit/f84a0831d1d02b782ad07d4f7feff79d96dd45ec) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): add required `publisherName` field to Azure Trusted Signing

- [#8653](https://github.com/electron-userland/electron-builder/pull/8653) [`796e1a07`](https://github.com/electron-userland/electron-builder/commit/796e1a072a2bbe97ced6f4be05325c704fc04b7f) Thanks [@IsaacAderogba](https://github.com/IsaacAderogba)! - fix: cscIKeyPassword must support empty string arguments

- [#8639](https://github.com/electron-userland/electron-builder/pull/8639) [`28006623`](https://github.com/electron-userland/electron-builder/commit/28006623a1a344007e283cdc65ce1a81f42a136d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor electron dist logic to avoid unnecessary console logs

- [#8654](https://github.com/electron-userland/electron-builder/pull/8654) [`9e11358f`](https://github.com/electron-userland/electron-builder/commit/9e11358fc28249675cd7ec4f7037408cc18dfa8a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: check ResolvedFileSet src when verifying symlinks to be within project directory

- Updated dependencies []:
  - dmg-builder@26.0.0-alpha.5
  - electron-builder-squirrel-windows@26.0.0-alpha.5

## 26.0.0-alpha.4

### Patch Changes

- [#8627](https://github.com/electron-userland/electron-builder/pull/8627) [`2a3195d9`](https://github.com/electron-userland/electron-builder/commit/2a3195d99f42e9b4f70e5719525db046a327aeb7) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add rfc3161 timestamp entry as default for azure signing to resolve Windows Defender alert

- [#8632](https://github.com/electron-userland/electron-builder/pull/8632) [`645e2abd`](https://github.com/electron-userland/electron-builder/commit/645e2abd5ed604fe4f4d9475cf2cedf4fe78436c) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: only sign concurrently when using local signtool. azure can't be in parallel due to resources being locked during usage

- Updated dependencies [[`dcd91a1f`](https://github.com/electron-userland/electron-builder/commit/dcd91a1f79be5bde7bb418b0eaa83d03f11d41fe)]:
  - electron-publish@26.0.0-alpha.4
  - dmg-builder@26.0.0-alpha.4
  - electron-builder-squirrel-windows@26.0.0-alpha.4

## 26.0.0-alpha.3

### Patch Changes

- [#8596](https://github.com/electron-userland/electron-builder/pull/8596) [`e0b0e351`](https://github.com/electron-userland/electron-builder/commit/e0b0e351baecc29e08d9f7d90f4699150b229416) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: refactor files for publishing to electron-publish

- [#8606](https://github.com/electron-userland/electron-builder/pull/8606) [`a0e635c1`](https://github.com/electron-userland/electron-builder/commit/a0e635c183633c291fd2e0a0e8c9a1c6b8e085a0) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add quotes to surround file path during azure signing to handle files with spaces

- [#8603](https://github.com/electron-userland/electron-builder/pull/8603) [`712a8bce`](https://github.com/electron-userland/electron-builder/commit/712a8bce56331cd89df270f182fa27bf365e985b) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: checking relative path without separator as that doesn't work on Windows

- [#8601](https://github.com/electron-userland/electron-builder/pull/8601) [`215fc36b`](https://github.com/electron-userland/electron-builder/commit/215fc36b5e8d243ef5bc77d31eb8e30d0e8bca9d) Thanks [@mmaietta](https://github.com/mmaietta)! - Revert "fix(win): use appInfo description as primary entry for FileDescription" to resolve https://github.com/electron-userland/electron-builder/issues/8599

- Updated dependencies [[`e0b0e351`](https://github.com/electron-userland/electron-builder/commit/e0b0e351baecc29e08d9f7d90f4699150b229416), [`d4ea0d99`](https://github.com/electron-userland/electron-builder/commit/d4ea0d998d0fb3ea3a75ca8d39a69a2f3c710962)]:
  - builder-util@26.0.0-alpha.3
  - dmg-builder@26.0.0-alpha.3
  - electron-builder-squirrel-windows@26.0.0-alpha.3
  - electron-publish@26.0.0-alpha.3

## 26.0.0-alpha.2

### Minor Changes

- [#8570](https://github.com/electron-userland/electron-builder/pull/8570) [`c8484305`](https://github.com/electron-userland/electron-builder/commit/c84843053a8f9e0b6af14c6b2ed33c5f82d495b3) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: migrate to official `electron/asar` packaging

- [#8588](https://github.com/electron-userland/electron-builder/pull/8588) [`8434e10d`](https://github.com/electron-userland/electron-builder/commit/8434e10dad0893ca11c5f3a17a70470065f96fa0) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: adding integration with @electron/fuses

### Patch Changes

- Updated dependencies []:
  - dmg-builder@26.0.0-alpha.2
  - electron-builder-squirrel-windows@26.0.0-alpha.2

## 26.0.0-alpha.1

### Patch Changes

- [#8577](https://github.com/electron-userland/electron-builder/pull/8577) [`e9eef0c1`](https://github.com/electron-userland/electron-builder/commit/e9eef0c1c7f73a5edfe3026f044c6278641077cb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add additional default exclusions to copy logic

- [#8576](https://github.com/electron-userland/electron-builder/pull/8576) [`3eab7143`](https://github.com/electron-userland/electron-builder/commit/3eab7143d74262caace81ea05e97617d07daf336) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: packages in the workspace not being under node_modules

- [#8575](https://github.com/electron-userland/electron-builder/pull/8575) [`dfa35c32`](https://github.com/electron-userland/electron-builder/commit/dfa35c321f6e68c6a102ddc49aa64985fb11d396) Thanks [@doctolivier](https://github.com/doctolivier)! - chore(deps): update @electron/rebuild to v3.7.0

- Updated dependencies [[`3eab7143`](https://github.com/electron-userland/electron-builder/commit/3eab7143d74262caace81ea05e97617d07daf336)]:
  - builder-util@26.0.0-alpha.1
  - dmg-builder@26.0.0-alpha.1
  - electron-builder-squirrel-windows@26.0.0-alpha.1
  - electron-publish@26.0.0-alpha.1

## 26.0.0-alpha.0

### Major Changes

- [#8572](https://github.com/electron-userland/electron-builder/pull/8572) [`0dbe357a`](https://github.com/electron-userland/electron-builder/commit/0dbe357ac5b4f3c51d9a6e9d7bbf0b1f142b5746) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: allowing additional entries in .desktop file, such as `[Desktop Actions <actionName>]`. Requires changing configuration `desktop` property to object to be more extensible in the future

- [#8562](https://github.com/electron-userland/electron-builder/pull/8562) [`b8185d48`](https://github.com/electron-userland/electron-builder/commit/b8185d48a75e65932196700e28bf71613dd141b4) Thanks [@beyondkmp](https://github.com/beyondkmp)! - support including node_modules in other subdirectories

### Minor Changes

- [#8525](https://github.com/electron-userland/electron-builder/pull/8525) [`13f55a3e`](https://github.com/electron-userland/electron-builder/commit/13f55a3ef070d946f5d80dd412a557bd38c98424) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: migrate `electronDist` to be an electron-builder `Hook`

- [#8394](https://github.com/electron-userland/electron-builder/pull/8394) [`ae9221d9`](https://github.com/electron-userland/electron-builder/commit/ae9221d947c2dedff7b655ddafceb9746f9f4460) Thanks [@xyloflake](https://github.com/xyloflake)! - feat: Implement autoupdates for pacman

### Patch Changes

- [#8573](https://github.com/electron-userland/electron-builder/pull/8573) [`1fee87a2`](https://github.com/electron-userland/electron-builder/commit/1fee87a20e1bca88f185967ca540d60177e13653) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update ejs to v3.1.10

- [#8566](https://github.com/electron-userland/electron-builder/pull/8566) [`e45fecf0`](https://github.com/electron-userland/electron-builder/commit/e45fecf04d1ba758ed524391a1fc161e5c57d305) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: change signing warning message to debug

- Updated dependencies [[`b8185d48`](https://github.com/electron-userland/electron-builder/commit/b8185d48a75e65932196700e28bf71613dd141b4)]:
  - builder-util@26.0.0-alpha.0
  - dmg-builder@26.0.0-alpha.0
  - electron-builder-squirrel-windows@26.0.0-alpha.0
  - electron-publish@26.0.0-alpha.0

## 25.1.8

### Patch Changes

- [#8560](https://github.com/electron-userland/electron-builder/pull/8560) [`4ff778eefd9089b3b38b67156eb39e8cf57fdd83`](https://github.com/electron-userland/electron-builder/commit/4ff778eefd9089b3b38b67156eb39e8cf57fdd83) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: Path does not end with the package name

- Updated dependencies []:
  - dmg-builder@25.1.8
  - electron-builder-squirrel-windows@25.1.8

## 25.1.7

### Patch Changes

- [#8537](https://github.com/electron-userland/electron-builder/pull/8537) [`2e84f01351bcfb8f32df17c17bfeeeebb87a713f`](https://github.com/electron-userland/electron-builder/commit/2e84f01351bcfb8f32df17c17bfeeeebb87a713f) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: pass in platform to electron-rebuild

- [#8545](https://github.com/electron-userland/electron-builder/pull/8545) [`fc3a78e4e61f916058fca9b15fc16f076c3fabd1`](https://github.com/electron-userland/electron-builder/commit/fc3a78e4e61f916058fca9b15fc16f076c3fabd1) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update devDependencies, including typescript

- [#8551](https://github.com/electron-userland/electron-builder/pull/8551) [`57cebf4dd4c722456245286d2fd795f7a5fc862c`](https://github.com/electron-userland/electron-builder/commit/57cebf4dd4c722456245286d2fd795f7a5fc862c) Thanks [@beyondkmp](https://github.com/beyondkmp)! - Check if the file already starts with a UTF-8 BOM

- [#8547](https://github.com/electron-userland/electron-builder/pull/8547) [`7488456309d80b88fbf99fb382752078dc8ddefa`](https://github.com/electron-userland/electron-builder/commit/7488456309d80b88fbf99fb382752078dc8ddefa) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix the main matcher patterns for !node_modules/xxxx

- Updated dependencies [[`2e84f01351bcfb8f32df17c17bfeeeebb87a713f`](https://github.com/electron-userland/electron-builder/commit/2e84f01351bcfb8f32df17c17bfeeeebb87a713f), [`fc3a78e4e61f916058fca9b15fc16f076c3fabd1`](https://github.com/electron-userland/electron-builder/commit/fc3a78e4e61f916058fca9b15fc16f076c3fabd1)]:
  - dmg-builder@25.1.7
  - builder-util@25.1.7
  - builder-util-runtime@9.2.10
  - electron-builder-squirrel-windows@25.1.7
  - electron-publish@25.1.7

## 25.1.6

### Patch Changes

- [#8533](https://github.com/electron-userland/electron-builder/pull/8533) [`cc8c70f7`](https://github.com/electron-userland/electron-builder/commit/cc8c70f7af5ca53b4c07b8ee32f460eabd4f9c34) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add `CodeSigningAccountName` as required prop in Azure Signing Options

- [#8531](https://github.com/electron-userland/electron-builder/pull/8531) [`eaf274d4`](https://github.com/electron-userland/electron-builder/commit/eaf274d447d27d27a7ad663c5642a38d66f69917) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: always produce Release .node builds

- Updated dependencies [[`097eeced`](https://github.com/electron-userland/electron-builder/commit/097eeced3c82a3f19d7b80f2a23f1f7749b8af92)]:
  - builder-util@25.1.6
  - dmg-builder@25.1.6
  - electron-builder-squirrel-windows@25.1.6
  - electron-publish@25.1.6

## 25.1.5

### Patch Changes

- [#8516](https://github.com/electron-userland/electron-builder/pull/8516) [`d1cb6bdb`](https://github.com/electron-userland/electron-builder/commit/d1cb6bdbf8111156bb16839f501bdd9e6d477338) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(chore): upgrading typescript and fixing compiler errors

- [#8524](https://github.com/electron-userland/electron-builder/pull/8524) [`62fd74dc`](https://github.com/electron-userland/electron-builder/commit/62fd74dcfa13a564706141d08e5d0dea11ecf33b) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: moving cscInfo logic into signtoolManager to distinguish the logic between custom sign, csc info, and azure signing

- Updated dependencies [[`d1cb6bdb`](https://github.com/electron-userland/electron-builder/commit/d1cb6bdbf8111156bb16839f501bdd9e6d477338)]:
  - builder-util@25.1.5
  - builder-util-runtime@9.2.9
  - dmg-builder@25.1.5
  - electron-builder-squirrel-windows@25.1.5
  - electron-publish@25.1.5

## 25.1.4

### Patch Changes

- [#8495](https://github.com/electron-userland/electron-builder/pull/8495) [`48489d18`](https://github.com/electron-userland/electron-builder/commit/48489d187a18d7167477fe8ee1f7412035feb9ca) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(docs): updating typedocs by extracting docs from documentation .md files

- [#8504](https://github.com/electron-userland/electron-builder/pull/8504) [`59f6cb01`](https://github.com/electron-userland/electron-builder/commit/59f6cb01945c27578052c0e81e588d5c8be459f8) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency @electron/notarize to v2.5.0

- [#8502](https://github.com/electron-userland/electron-builder/pull/8502) [`4b2f6937`](https://github.com/electron-userland/electron-builder/commit/4b2f6937793a69fe15b35022e3ccca3be66b157d) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: force using `applicationId` if provided before falling back to identityName or app name

- [#8501](https://github.com/electron-userland/electron-builder/pull/8501) [`f146b02f`](https://github.com/electron-userland/electron-builder/commit/f146b02f88e38eb55a374d67078a6bfb25b55bca) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(docs): update more docs with proper hyperlinks

- Updated dependencies [[`4cacee4d`](https://github.com/electron-userland/electron-builder/commit/4cacee4d63ebfc9aacf156bd8b7faa80be1325dc), [`9ab4ff92`](https://github.com/electron-userland/electron-builder/commit/9ab4ff92c0ab441a9ca422f87fbed2f3544dde5e)]:
  - builder-util@25.1.4
  - dmg-builder@25.1.4
  - electron-builder-squirrel-windows@25.1.4
  - electron-publish@25.1.4

## 25.1.3

### Patch Changes

- [#8481](https://github.com/electron-userland/electron-builder/pull/8481) [`216eaf93`](https://github.com/electron-userland/electron-builder/commit/216eaf935da870f0a1a1b14f2b852f879d467710) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: Fix issues with conflictDependency that have two or more layers

- [#8491](https://github.com/electron-userland/electron-builder/pull/8491) [`178a3c40`](https://github.com/electron-userland/electron-builder/commit/178a3c40f35fa9e91a2e4942f61423effa1289e4) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: migrating to typedoc and updating/improving type+interface definitions

- Updated dependencies [[`178a3c40`](https://github.com/electron-userland/electron-builder/commit/178a3c40f35fa9e91a2e4942f61423effa1289e4), [`5e21509a`](https://github.com/electron-userland/electron-builder/commit/5e21509a3f40d1a21f6f9ec9bf1d9d72c7149a21)]:
  - builder-util@25.1.3
  - builder-util-runtime@9.2.8
  - dmg-builder@25.1.3
  - electron-builder-squirrel-windows@25.1.3
  - electron-publish@25.1.3

## 25.1.2

### Patch Changes

- [#8486](https://github.com/electron-userland/electron-builder/pull/8486) [`d56cd274`](https://github.com/electron-userland/electron-builder/commit/d56cd274b9d0fedb71889293164a15e51f7cc744) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deploy): redeploy all packages to sync semver ranges

- Updated dependencies [[`d56cd274`](https://github.com/electron-userland/electron-builder/commit/d56cd274b9d0fedb71889293164a15e51f7cc744)]:
  - builder-util@25.1.2
  - builder-util-runtime@9.2.7
  - dmg-builder@25.1.2
  - electron-builder-squirrel-windows@25.1.2
  - electron-publish@25.1.2

## 25.1.1

### Patch Changes

- [#8482](https://github.com/electron-userland/electron-builder/pull/8482) [`ff8059e3`](https://github.com/electron-userland/electron-builder/commit/ff8059e385efbf017b9e325e4e7649b5cb6dff15) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: resolveConfig logic ignores `.mjs` filter

## 25.1.0

### Minor Changes

- [#8458](https://github.com/electron-userland/electron-builder/pull/8458) [`d50d5634`](https://github.com/electron-userland/electron-builder/commit/d50d563408c117f82863d0611311226d53ef6e8e) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Implement Azure Trusted Signing

### Patch Changes

- [#8450](https://github.com/electron-userland/electron-builder/pull/8450) [`55671bd2`](https://github.com/electron-userland/electron-builder/commit/55671bd2159d4da8934e7083077d9cc854dc85fb) Thanks [@leey0818](https://github.com/leey0818)! - fix: correct native dependency tree mismatch in app-builder rebuild

- [#8469](https://github.com/electron-userland/electron-builder/pull/8469) [`770b19f5`](https://github.com/electron-userland/electron-builder/commit/770b19f58c5f697618baa604a686a8ade97fea2d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update resedit to 1.7.1

- [#8467](https://github.com/electron-userland/electron-builder/pull/8467) [`6fe83950`](https://github.com/electron-userland/electron-builder/commit/6fe83950a4195e4ff6611e3ebf91bd2e66d811dd) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update docs to include more interfaces and release configuration

- [#8463](https://github.com/electron-userland/electron-builder/pull/8463) [`c081df8e`](https://github.com/electron-userland/electron-builder/commit/c081df8e04494645028c4160bcc1376f029cbca5) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: improving file path logging to be relative paths when within process.cwd()

- [#8472](https://github.com/electron-userland/electron-builder/pull/8472) [`28aeb272`](https://github.com/electron-userland/electron-builder/commit/28aeb272ed24d6c3db3c61d551a7afa3794fef4d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update dependency @electron/notarize to v2.4.0

- Updated dependencies [[`27a8a60c`](https://github.com/electron-userland/electron-builder/commit/27a8a60c86adeaf792bbd0c33f3de23400ded2d4)]:
  - builder-util@25.1.0
  - dmg-builder@25.1.0
  - electron-builder-squirrel-windows@25.1.0
  - electron-publish@25.1.0

## 25.0.6

### Patch Changes

- [#8455](https://github.com/electron-userland/electron-builder/pull/8455) [`5c8373d1`](https://github.com/electron-userland/electron-builder/commit/5c8373d15f99ee9a4c46ed164f95bf1d4a11db28) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow usage of "module" typ config files

- Updated dependencies [[`be625e06`](https://github.com/electron-userland/electron-builder/commit/be625e06273e56de09ed3298209858043fcd1151)]:
  - builder-util@25.0.6
  - builder-util-runtime@9.2.6
  - dmg-builder@25.0.6
  - electron-builder-squirrel-windows@25.0.6
  - electron-publish@25.0.6

## 25.0.5

### Patch Changes

- [#8424](https://github.com/electron-userland/electron-builder/pull/8424) [`8e6c1712`](https://github.com/electron-userland/electron-builder/commit/8e6c17124cdc523620a66efaf871ef8d335c0f49) Thanks [@lutzroeder](https://github.com/lutzroeder)! - fix: Snap publish regression in pulling publish config

- Updated dependencies []:
  - dmg-builder@25.0.5
  - electron-builder-squirrel-windows@25.0.5

## 25.0.4

### Patch Changes

- [#8392](https://github.com/electron-userland/electron-builder/pull/8392) [`12c52a81`](https://github.com/electron-userland/electron-builder/commit/12c52a81420f04ec0e205dd83798c2b0b773011d) Thanks [@beyondkmp](https://github.com/beyondkmp)! - Automatically place .node files into app.asar.unpack

- [#8406](https://github.com/electron-userland/electron-builder/pull/8406) [`f7daeb99`](https://github.com/electron-userland/electron-builder/commit/f7daeb9976353f7b12c093c88b6e1136b6317880) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: return parent dir for local dependency

- [#8398](https://github.com/electron-userland/electron-builder/pull/8398) [`5ab2bee1`](https://github.com/electron-userland/electron-builder/commit/5ab2bee1e1db77967c65d56443f0dc79de5071da) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: add disableDefaultIgnoredFiles option

- Updated dependencies []:
  - dmg-builder@25.0.4
  - electron-builder-squirrel-windows@25.0.4

## 25.0.3

### Patch Changes

- [#8384](https://github.com/electron-userland/electron-builder/pull/8384) [`f8fbdd12`](https://github.com/electron-userland/electron-builder/commit/f8fbdd122ecdc7a967f3fbeef3572dfd133cc5e3) Thanks [@BlackHole1](https://github.com/BlackHole1)! - Fix the issue of being unable to sign binary files in the Windows runner on Github Actions

- [#8371](https://github.com/electron-userland/electron-builder/pull/8371) [`afd81326`](https://github.com/electron-userland/electron-builder/commit/afd813265d346b7bddba7ea63563c876f630088e) Thanks [@beyondkmp](https://github.com/beyondkmp)! - delete the symlink file when the target is empty

- Updated dependencies [[`553c737b`](https://github.com/electron-userland/electron-builder/commit/553c737b2cf1ad835690f7db3c1907ae88944d15)]:
  - builder-util@25.0.3
  - dmg-builder@25.0.3
  - electron-builder-squirrel-windows@25.0.3
  - electron-publish@25.0.3

## 25.0.2

### Patch Changes

- [#8356](https://github.com/electron-userland/electron-builder/pull/8356) [`2541eb62`](https://github.com/electron-userland/electron-builder/commit/2541eb62a6a8338c87f3d032ff48ed154c2d3cca) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: adding additional logging when importing/requiring a module in case the hook script is invalid or unable to be executed

- [#8368](https://github.com/electron-userland/electron-builder/pull/8368) [`2acdf65d`](https://github.com/electron-userland/electron-builder/commit/2acdf65d47ad4b8fb546a00833d646a5e58e5428) Thanks [@pimterry](https://github.com/pimterry)! - fix: don't setuid chrome-sandbox when not required

- [#8372](https://github.com/electron-userland/electron-builder/pull/8372) [`c85b73d7`](https://github.com/electron-userland/electron-builder/commit/c85b73d7c8dcefe86b0b350946af1cea951e6aae) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow enabling tsc lib checking on electron-updater package

- [#8375](https://github.com/electron-userland/electron-builder/pull/8375) [`54c1059b`](https://github.com/electron-userland/electron-builder/commit/54c1059b961f7c2a493d26b7e6ef674911069cad) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: checking cancellation token during pack and any retry tasks to exit early on process "cancel"

- [#8364](https://github.com/electron-userland/electron-builder/pull/8364) [`2a0ea65c`](https://github.com/electron-userland/electron-builder/commit/2a0ea65caad1067a193b72d684e7c1f95cdecce5) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update babel monorepo

- Updated dependencies [[`54c1059b`](https://github.com/electron-userland/electron-builder/commit/54c1059b961f7c2a493d26b7e6ef674911069cad)]:
  - builder-util@25.0.2
  - dmg-builder@25.0.2
  - electron-builder-squirrel-windows@25.0.2
  - electron-publish@25.0.2

## 25.0.1

### Patch Changes

- [#8352](https://github.com/electron-userland/electron-builder/pull/8352) [`372b046b`](https://github.com/electron-userland/electron-builder/commit/372b046bec23ba0390a6cdb3b4390f033796c833) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): `disablePreGypCopy: true` to handle mac universal builds (fixes #8347)

- [#8341](https://github.com/electron-userland/electron-builder/pull/8341) [`578a7e1a`](https://github.com/electron-userland/electron-builder/commit/578a7e1a0fcf2a700fe5fadcb1567c1193bd978d) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency @electron/osx-sign to v1.3.1

- Updated dependencies [[`089dd639`](https://github.com/electron-userland/electron-builder/commit/089dd6396c9638910967c1968d9b8056acd952a9)]:
  - builder-util@25.0.1
  - dmg-builder@25.0.1
  - electron-builder-squirrel-windows@25.0.1
  - electron-publish@25.0.1

## 25.0.0

### Minor Changes

- [#8190](https://github.com/electron-userland/electron-builder/pull/8190) [`503da26f`](https://github.com/electron-userland/electron-builder/commit/503da26f1ef71bff19bd173bdce4052c48ddc5cc) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: update app-builder-bin to 5.0-alpha release

- [#8123](https://github.com/electron-userland/electron-builder/pull/8123) [`031d7d5b`](https://github.com/electron-userland/electron-builder/commit/031d7d5bdf911cb6dc4b0b108f82df44f4c2b224) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: add disableSanityCheckAsar to allow encrypted asars

- [#8150](https://github.com/electron-userland/electron-builder/pull/8150) [`f4e6ae29`](https://github.com/electron-userland/electron-builder/commit/f4e6ae2931cbf79670b5f2c252a91bed03d96546) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add functionality to just publish artifacts

- [#8218](https://github.com/electron-userland/electron-builder/pull/8218) [`22737b2b`](https://github.com/electron-userland/electron-builder/commit/22737b2b2db5a10785b1ed3fd05fd9d237fcd731) Thanks [@PBK-B](https://github.com/PBK-B)! - feat(mac): support macos signature `additionalArguments` parameter

- [#8159](https://github.com/electron-userland/electron-builder/pull/8159) [`15bffa00`](https://github.com/electron-userland/electron-builder/commit/15bffa00d429d9f333b737712fb3a13f5d26ea53) Thanks [@rotu](https://github.com/rotu)! - Use `APPLE_TEAM_ID` env var when using notarizing with `APPLE_ID`.
  Deprecate legacy (`altool`) notarization API.

- [#8120](https://github.com/electron-userland/electron-builder/pull/8120) [`00f46e6f`](https://github.com/electron-userland/electron-builder/commit/00f46e6f60a8a762a2094264c2f2473f0a6334be) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: support `additionalLightArgs` for msi target

- [#8142](https://github.com/electron-userland/electron-builder/pull/8142) [`8160363a`](https://github.com/electron-userland/electron-builder/commit/8160363ac2821242ab22e225a9038b56e4798cc6) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add config options for setting `MinVersion` and `MaxVersionTested` fields in appx manifest

- [#8153](https://github.com/electron-userland/electron-builder/pull/8153) [`8e36be11`](https://github.com/electron-userland/electron-builder/commit/8e36be113489c1afa6ce5ee6cdda73049bc619a6) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: export Packager sub-classes from main electron-builder types

- [#8194](https://github.com/electron-userland/electron-builder/pull/8194) [`588c5db4`](https://github.com/electron-userland/electron-builder/commit/588c5db47c97e06b540bdc7f7a6de9a936a7603b) Thanks [@rafaberaldo](https://github.com/rafaberaldo)! - feat: add `afterExtract` hook to build process with the same payload interface as `beforePack` and `afterPack`

- [#8112](https://github.com/electron-userland/electron-builder/pull/8112) [`9edfee6d`](https://github.com/electron-userland/electron-builder/commit/9edfee6da2de0cfedafebceef0dbfea1a0a17644) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: implementing electron/rebuild with config option `nativeRebuilder` default: `legacy` to support Yarn 3 (modes: `parallel` or `sequential`)

### Patch Changes

- [#8119](https://github.com/electron-userland/electron-builder/pull/8119) [`5277354c`](https://github.com/electron-userland/electron-builder/commit/5277354c2363e66f101e306716c669a4606152bd) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update dependency typescript-json-schema to v0.63.0

- [#8304](https://github.com/electron-userland/electron-builder/pull/8304) [`1ac86c9e`](https://github.com/electron-userland/electron-builder/commit/1ac86c9ea277a89611d415eb7f2ef70441b0eb28) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update pnpm to 9.4.0

- [#8128](https://github.com/electron-userland/electron-builder/pull/8128) [`555dc909`](https://github.com/electron-userland/electron-builder/commit/555dc909a97cbaab5bc5df6cdf6f1176dff1e604) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix: order files within asar for smaller incremental updates

- [#8182](https://github.com/electron-userland/electron-builder/pull/8182) [`b43490a2`](https://github.com/electron-userland/electron-builder/commit/b43490a274722aba398594bcf0156d1b3687e0d2) Thanks [@duzda](https://github.com/duzda)! - feat(linux): add music mac to linux category

- [#8323](https://github.com/electron-userland/electron-builder/pull/8323) [`fa3275c0`](https://github.com/electron-userland/electron-builder/commit/fa3275c05b334f59453d04551fffa24bfa558e48) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update dependency typescript to v5.5.3

- [#8135](https://github.com/electron-userland/electron-builder/pull/8135) [`c2392de7`](https://github.com/electron-userland/electron-builder/commit/c2392de71a8f7abc092a00452eac63dd24b34e88) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: unstable hdiutil retry mechanism

- [#8291](https://github.com/electron-userland/electron-builder/pull/8291) [`ad668ae1`](https://github.com/electron-userland/electron-builder/commit/ad668ae14ef60fb91dd74aa71562f2fd68fbaa48) Thanks [@IsaacAderogba](https://github.com/IsaacAderogba)! - fix: add MemoLazy to fix codeSigningInfo not responding to changed args

- [#8206](https://github.com/electron-userland/electron-builder/pull/8206) [`51111a87`](https://github.com/electron-userland/electron-builder/commit/51111a87a541ccf826dcd11393b4b3a0e83ca368) Thanks [@ifurther](https://github.com/ifurther)! - feat(appx): Update identityName for windows 10

- [#8216](https://github.com/electron-userland/electron-builder/pull/8216) [`08852365`](https://github.com/electron-userland/electron-builder/commit/088523652934b87419c15c068459627dcf9a0535) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update read-config-file dependency

- [#8286](https://github.com/electron-userland/electron-builder/pull/8286) [`4a4023c3`](https://github.com/electron-userland/electron-builder/commit/4a4023c3661b9e190e526965b894f90bdcea87ab) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix Folder's named "constructor" not being included in asar

- [#8310](https://github.com/electron-userland/electron-builder/pull/8310) [`145ecb66`](https://github.com/electron-userland/electron-builder/commit/145ecb66baabd39ca523ebbba26ef484384fe8e7) Thanks [@beyondkmp](https://github.com/beyondkmp)! - update binary checking

- [#8126](https://github.com/electron-userland/electron-builder/pull/8126) [`445911a7`](https://github.com/electron-userland/electron-builder/commit/445911a75f9efd6fe61e586ebed6a210d0efcd41) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(docs): update Bitbucket Options token doc

- [#8327](https://github.com/electron-userland/electron-builder/pull/8327) [`f9eae653`](https://github.com/electron-userland/electron-builder/commit/f9eae653985f332ead7545490c73aa27d90c35cd) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency minimatch to v10

- [#8124](https://github.com/electron-userland/electron-builder/pull/8124) [`e0292581`](https://github.com/electron-userland/electron-builder/commit/e02925818258954747188a5eb2ece5047452b89a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: move `disableSanityCheckPackage` to within `checkFileInPackage` to not bypass non-asar usage

- [#8254](https://github.com/electron-userland/electron-builder/pull/8254) [`dc5d7c8d`](https://github.com/electron-userland/electron-builder/commit/dc5d7c8dafd4aca7192d05b2978c3e66f30e38f3) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: @electron/remote wrongly into Windows app.asar

- [#8133](https://github.com/electron-userland/electron-builder/pull/8133) [`44b04463`](https://github.com/electron-userland/electron-builder/commit/44b04463bf581b4c013586c9010733b518a802a4) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: replace SYSTEMROOT with $SYSDIR

- [#8227](https://github.com/electron-userland/electron-builder/pull/8227) [`48c59535`](https://github.com/electron-userland/electron-builder/commit/48c59535f84cd16fb2e44d71f6b75c25c739b993) Thanks [@rotu](https://github.com/rotu)! - fix(docs): update autoupdate docs noting that channels work with Github

- [#8281](https://github.com/electron-userland/electron-builder/pull/8281) [`9a0b3c6e`](https://github.com/electron-userland/electron-builder/commit/9a0b3c6e0201ba32c26b2f96e2e9abf7af2ef666) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: resolve CI/CD docs generation issue and update schema

- [#8125](https://github.com/electron-userland/electron-builder/pull/8125) [`c6c9d59e`](https://github.com/electron-userland/electron-builder/commit/c6c9d59e4cc8444ab847a14bf64364b065a384ee) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): use appInfo description as primary entry for FileDescription

- [#8267](https://github.com/electron-userland/electron-builder/pull/8267) [`9d559738`](https://github.com/electron-userland/electron-builder/commit/9d55973879a045111c986ddb27b37f3c1fb5a0c0) Thanks [@George-Payne](https://github.com/George-Payne)! - fix: don't log ignored error when requiring custom publisher

- [#8110](https://github.com/electron-userland/electron-builder/pull/8110) [`fa7982f1`](https://github.com/electron-userland/electron-builder/commit/fa7982f19feddcb9479ff83af8db1974aea1f8d6) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: entering alpha release stage

- [#8185](https://github.com/electron-userland/electron-builder/pull/8185) [`5e41c5e8`](https://github.com/electron-userland/electron-builder/commit/5e41c5e8e440f7c6d139fc0e311efa46bc2846c3) Thanks [@mifi](https://github.com/mifi)! - fix: Treat cscLink empty string same as null

- [#8271](https://github.com/electron-userland/electron-builder/pull/8271) [`3b99eb39`](https://github.com/electron-userland/electron-builder/commit/3b99eb394f41dc336c1290cf29fb7ce90a3bf6a3) Thanks [@kochie](https://github.com/kochie)! - fix: update @electron/notarize to latest version

- [#8245](https://github.com/electron-userland/electron-builder/pull/8245) [`13e0e0d2`](https://github.com/electron-userland/electron-builder/commit/13e0e0d2a272e6111024a28e1c3619dd1769366c) Thanks [@indutny-signal](https://github.com/indutny-signal)! - write asar integrity resource on windows

- [#8314](https://github.com/electron-userland/electron-builder/pull/8314) [`1337f158`](https://github.com/electron-userland/electron-builder/commit/1337f158c93d4c83ebaefb20833811fd90f05f16) Thanks [@beyondkmp](https://github.com/beyondkmp)! - change license file's encode to utf8 with BOM

- [#8101](https://github.com/electron-userland/electron-builder/pull/8101) [`9bcede88`](https://github.com/electron-userland/electron-builder/commit/9bcede88f2083d41266e48dfa712adc2d223bd7f) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix(mac): add retry mechanism in mac code signing for `electron/osx-sign`.

- [#8140](https://github.com/electron-userland/electron-builder/pull/8140) [`99a6150e`](https://github.com/electron-userland/electron-builder/commit/99a6150ea02c91a7e7e657c667328eb734e29b8f) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: update autoupdate docs to describe module-based support. set nativeRebuilder default value to use electron/rebuild

- Updated dependencies [[`503da26f`](https://github.com/electron-userland/electron-builder/commit/503da26f1ef71bff19bd173bdce4052c48ddc5cc), [`3d4cc7ae`](https://github.com/electron-userland/electron-builder/commit/3d4cc7ae01c4f6154d6ea59726578b1ff99b9daf), [`1ac86c9e`](https://github.com/electron-userland/electron-builder/commit/1ac86c9ea277a89611d415eb7f2ef70441b0eb28), [`c2392de7`](https://github.com/electron-userland/electron-builder/commit/c2392de71a8f7abc092a00452eac63dd24b34e88), [`ad668ae1`](https://github.com/electron-userland/electron-builder/commit/ad668ae14ef60fb91dd74aa71562f2fd68fbaa48), [`445911a7`](https://github.com/electron-userland/electron-builder/commit/445911a75f9efd6fe61e586ebed6a210d0efcd41), [`140e2f0e`](https://github.com/electron-userland/electron-builder/commit/140e2f0eb0df79c2a46e35024e96d0563355fc89), [`db1894d7`](https://github.com/electron-userland/electron-builder/commit/db1894d78a0bbf8377a787a25dddc17af22a4667), [`a999da48`](https://github.com/electron-userland/electron-builder/commit/a999da48480b5024d97c3028a655bb33b00fc3bc), [`88bbbdbe`](https://github.com/electron-userland/electron-builder/commit/88bbbdbe81936df1701f26138170e0f337c4f0d4), [`48c59535`](https://github.com/electron-userland/electron-builder/commit/48c59535f84cd16fb2e44d71f6b75c25c739b993), [`8e36be11`](https://github.com/electron-userland/electron-builder/commit/8e36be113489c1afa6ce5ee6cdda73049bc619a6), [`3ae3589a`](https://github.com/electron-userland/electron-builder/commit/3ae3589a63c2d915b8456d9dc81a965a1366c73b), [`fa7982f1`](https://github.com/electron-userland/electron-builder/commit/fa7982f19feddcb9479ff83af8db1974aea1f8d6)]:
  - builder-util@25.0.0
  - builder-util-runtime@9.2.5
  - dmg-builder@25.0.0
  - electron-builder-squirrel-windows@25.0.0
  - electron-publish@25.0.0

## 25.0.0-alpha.13

### Patch Changes

- [#8323](https://github.com/electron-userland/electron-builder/pull/8323) [`fa3275c0`](https://github.com/electron-userland/electron-builder/commit/fa3275c05b334f59453d04551fffa24bfa558e48) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update dependency typescript to v5.5.3

- [#8310](https://github.com/electron-userland/electron-builder/pull/8310) [`145ecb66`](https://github.com/electron-userland/electron-builder/commit/145ecb66baabd39ca523ebbba26ef484384fe8e7) Thanks [@beyondkmp](https://github.com/beyondkmp)! - update binary checking

- [#8327](https://github.com/electron-userland/electron-builder/pull/8327) [`f9eae653`](https://github.com/electron-userland/electron-builder/commit/f9eae653985f332ead7545490c73aa27d90c35cd) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deps): update dependency minimatch to v10

- [#8314](https://github.com/electron-userland/electron-builder/pull/8314) [`1337f158`](https://github.com/electron-userland/electron-builder/commit/1337f158c93d4c83ebaefb20833811fd90f05f16) Thanks [@beyondkmp](https://github.com/beyondkmp)! - change license file's encode to utf8 with BOM

- Updated dependencies [[`db1894d7`](https://github.com/electron-userland/electron-builder/commit/db1894d78a0bbf8377a787a25dddc17af22a4667)]:
  - builder-util@25.0.0-alpha.13
  - dmg-builder@25.0.0-alpha.13
  - electron-builder-squirrel-windows@25.0.0-alpha.13
  - electron-publish@25.0.0-alpha.13

## 25.0.0-alpha.12

### Patch Changes

- [#8304](https://github.com/electron-userland/electron-builder/pull/8304) [`1ac86c9e`](https://github.com/electron-userland/electron-builder/commit/1ac86c9ea277a89611d415eb7f2ef70441b0eb28) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update pnpm to 9.4.0

- [#8291](https://github.com/electron-userland/electron-builder/pull/8291) [`ad668ae1`](https://github.com/electron-userland/electron-builder/commit/ad668ae14ef60fb91dd74aa71562f2fd68fbaa48) Thanks [@IsaacAderogba](https://github.com/IsaacAderogba)! - fix: add MemoLazy to fix codeSigningInfo not responding to changed args

- Updated dependencies [[`1ac86c9e`](https://github.com/electron-userland/electron-builder/commit/1ac86c9ea277a89611d415eb7f2ef70441b0eb28), [`ad668ae1`](https://github.com/electron-userland/electron-builder/commit/ad668ae14ef60fb91dd74aa71562f2fd68fbaa48)]:
  - builder-util@25.0.0-alpha.12
  - builder-util-runtime@9.2.5-alpha.4
  - dmg-builder@25.0.0-alpha.12
  - electron-builder-squirrel-windows@25.0.0-alpha.12
  - electron-publish@25.0.0-alpha.12

## 25.0.0-alpha.11

### Patch Changes

- [#8286](https://github.com/electron-userland/electron-builder/pull/8286) [`4a4023c3`](https://github.com/electron-userland/electron-builder/commit/4a4023c3661b9e190e526965b894f90bdcea87ab) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix Folder's named "constructor" not being included in asar

- Updated dependencies []:
  - dmg-builder@25.0.0-alpha.11
  - electron-builder-squirrel-windows@25.0.0-alpha.11

## 25.0.0-alpha.10

### Patch Changes

- [#8206](https://github.com/electron-userland/electron-builder/pull/8206) [`51111a87`](https://github.com/electron-userland/electron-builder/commit/51111a87a541ccf826dcd11393b4b3a0e83ca368) Thanks [@ifurther](https://github.com/ifurther)! - feat(appx): Update identityName for windows 10

- [#8254](https://github.com/electron-userland/electron-builder/pull/8254) [`dc5d7c8d`](https://github.com/electron-userland/electron-builder/commit/dc5d7c8dafd4aca7192d05b2978c3e66f30e38f3) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: @electron/remote wrongly into Windows app.asar

- [#8281](https://github.com/electron-userland/electron-builder/pull/8281) [`9a0b3c6e`](https://github.com/electron-userland/electron-builder/commit/9a0b3c6e0201ba32c26b2f96e2e9abf7af2ef666) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: resolve CI/CD docs generation issue and update schema

- [#8267](https://github.com/electron-userland/electron-builder/pull/8267) [`9d559738`](https://github.com/electron-userland/electron-builder/commit/9d55973879a045111c986ddb27b37f3c1fb5a0c0) Thanks [@George-Payne](https://github.com/George-Payne)! - fix: don't log ignored error when requiring custom publisher

- [#8271](https://github.com/electron-userland/electron-builder/pull/8271) [`3b99eb39`](https://github.com/electron-userland/electron-builder/commit/3b99eb394f41dc336c1290cf29fb7ce90a3bf6a3) Thanks [@kochie](https://github.com/kochie)! - fix: update @electron/notarize to latest version

- [#8245](https://github.com/electron-userland/electron-builder/pull/8245) [`13e0e0d2`](https://github.com/electron-userland/electron-builder/commit/13e0e0d2a272e6111024a28e1c3619dd1769366c) Thanks [@indutny-signal](https://github.com/indutny-signal)! - write asar integrity resource on windows

- Updated dependencies [[`140e2f0e`](https://github.com/electron-userland/electron-builder/commit/140e2f0eb0df79c2a46e35024e96d0563355fc89), [`88bbbdbe`](https://github.com/electron-userland/electron-builder/commit/88bbbdbe81936df1701f26138170e0f337c4f0d4)]:
  - builder-util-runtime@9.2.5-alpha.3
  - builder-util@25.0.0-alpha.10
  - dmg-builder@25.0.0-alpha.10
  - electron-builder-squirrel-windows@25.0.0-alpha.10
  - electron-publish@25.0.0-alpha.10

## 25.0.0-alpha.9

### Minor Changes

- [#8190](https://github.com/electron-userland/electron-builder/pull/8190) [`503da26f`](https://github.com/electron-userland/electron-builder/commit/503da26f1ef71bff19bd173bdce4052c48ddc5cc) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: update app-builder-bin to 5.0-alpha release

### Patch Changes

- [#8227](https://github.com/electron-userland/electron-builder/pull/8227) [`48c59535`](https://github.com/electron-userland/electron-builder/commit/48c59535f84cd16fb2e44d71f6b75c25c739b993) Thanks [@rotu](https://github.com/rotu)! - fix(docs): update autoupdate docs noting that channels work with Github

- Updated dependencies [[`503da26f`](https://github.com/electron-userland/electron-builder/commit/503da26f1ef71bff19bd173bdce4052c48ddc5cc), [`48c59535`](https://github.com/electron-userland/electron-builder/commit/48c59535f84cd16fb2e44d71f6b75c25c739b993)]:
  - builder-util@25.0.0-alpha.9
  - dmg-builder@25.0.0-alpha.9
  - electron-builder-squirrel-windows@25.0.0-alpha.9
  - electron-publish@25.0.0-alpha.9

## 25.0.0-alpha.8

### Minor Changes

- [#8218](https://github.com/electron-userland/electron-builder/pull/8218) [`22737b2b`](https://github.com/electron-userland/electron-builder/commit/22737b2b2db5a10785b1ed3fd05fd9d237fcd731) Thanks [@PBK-B](https://github.com/PBK-B)! - feat(mac): support macos signature `additionalArguments` parameter

- [#8194](https://github.com/electron-userland/electron-builder/pull/8194) [`588c5db4`](https://github.com/electron-userland/electron-builder/commit/588c5db47c97e06b540bdc7f7a6de9a936a7603b) Thanks [@rafaberaldo](https://github.com/rafaberaldo)! - feat: add `afterExtract` hook to build process with the same payload interface as `beforePack` and `afterPack`

### Patch Changes

- [#8216](https://github.com/electron-userland/electron-builder/pull/8216) [`08852365`](https://github.com/electron-userland/electron-builder/commit/088523652934b87419c15c068459627dcf9a0535) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: update read-config-file dependency

- Updated dependencies []:
  - dmg-builder@25.0.0-alpha.8
  - electron-builder-squirrel-windows@25.0.0-alpha.8

## 25.0.0-alpha.7

### Patch Changes

- [#8182](https://github.com/electron-userland/electron-builder/pull/8182) [`b43490a2`](https://github.com/electron-userland/electron-builder/commit/b43490a274722aba398594bcf0156d1b3687e0d2) Thanks [@duzda](https://github.com/duzda)! - feat(linux): add music mac to linux category

- [#8185](https://github.com/electron-userland/electron-builder/pull/8185) [`5e41c5e8`](https://github.com/electron-userland/electron-builder/commit/5e41c5e8e440f7c6d139fc0e311efa46bc2846c3) Thanks [@mifi](https://github.com/mifi)! - fix: Treat cscLink empty string same as null

- Updated dependencies [[`3ae3589a`](https://github.com/electron-userland/electron-builder/commit/3ae3589a63c2d915b8456d9dc81a965a1366c73b)]:
  - electron-publish@25.0.0-alpha.7
  - dmg-builder@25.0.0-alpha.7
  - electron-builder-squirrel-windows@25.0.0-alpha.7

## 25.0.0-alpha.6

### Minor Changes

- [#8150](https://github.com/electron-userland/electron-builder/pull/8150) [`f4e6ae29`](https://github.com/electron-userland/electron-builder/commit/f4e6ae2931cbf79670b5f2c252a91bed03d96546) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add functionality to just publish artifacts

- [#8159](https://github.com/electron-userland/electron-builder/pull/8159) [`15bffa00`](https://github.com/electron-userland/electron-builder/commit/15bffa00d429d9f333b737712fb3a13f5d26ea53) Thanks [@rotu](https://github.com/rotu)! - Use `APPLE_TEAM_ID` env var when using notarizing with `APPLE_ID`.
  Deprecate legacy (`altool`) notarization API.

- [#8142](https://github.com/electron-userland/electron-builder/pull/8142) [`8160363a`](https://github.com/electron-userland/electron-builder/commit/8160363ac2821242ab22e225a9038b56e4798cc6) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: add config options for setting `MinVersion` and `MaxVersionTested` fields in appx manifest

- [#8153](https://github.com/electron-userland/electron-builder/pull/8153) [`8e36be11`](https://github.com/electron-userland/electron-builder/commit/8e36be113489c1afa6ce5ee6cdda73049bc619a6) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: export Packager sub-classes from main electron-builder types

### Patch Changes

- Updated dependencies [[`a999da48`](https://github.com/electron-userland/electron-builder/commit/a999da48480b5024d97c3028a655bb33b00fc3bc), [`8e36be11`](https://github.com/electron-userland/electron-builder/commit/8e36be113489c1afa6ce5ee6cdda73049bc619a6)]:
  - builder-util@25.0.0-alpha.6
  - dmg-builder@25.0.0-alpha.6
  - electron-builder-squirrel-windows@25.0.0-alpha.6
  - electron-publish@25.0.0-alpha.6

## 25.0.0-alpha.5

### Patch Changes

- [#8140](https://github.com/electron-userland/electron-builder/pull/8140) [`99a6150e`](https://github.com/electron-userland/electron-builder/commit/99a6150ea02c91a7e7e657c667328eb734e29b8f) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: update autoupdate docs to describe module-based support. set nativeRebuilder default value to use electron/rebuild

- Updated dependencies []:
  - dmg-builder@25.0.0-alpha.5
  - electron-builder-squirrel-windows@25.0.0-alpha.5

## 25.0.0-alpha.4

### Patch Changes

- [#8135](https://github.com/electron-userland/electron-builder/pull/8135) [`c2392de7`](https://github.com/electron-userland/electron-builder/commit/c2392de71a8f7abc092a00452eac63dd24b34e88) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: unstable hdiutil retry mechanism

- [#8133](https://github.com/electron-userland/electron-builder/pull/8133) [`44b04463`](https://github.com/electron-userland/electron-builder/commit/44b04463bf581b4c013586c9010733b518a802a4) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix: replace SYSTEMROOT with $SYSDIR

- Updated dependencies [[`c2392de7`](https://github.com/electron-userland/electron-builder/commit/c2392de71a8f7abc092a00452eac63dd24b34e88)]:
  - builder-util@25.0.0-alpha.4
  - dmg-builder@25.0.0-alpha.4
  - electron-builder-squirrel-windows@25.0.0-alpha.4
  - electron-publish@25.0.0-alpha.4

## 25.0.0-alpha.3

### Patch Changes

- [#8128](https://github.com/electron-userland/electron-builder/pull/8128) [`555dc909`](https://github.com/electron-userland/electron-builder/commit/555dc909a97cbaab5bc5df6cdf6f1176dff1e604) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix: order files within asar for smaller incremental updates

- [#8126](https://github.com/electron-userland/electron-builder/pull/8126) [`445911a7`](https://github.com/electron-userland/electron-builder/commit/445911a75f9efd6fe61e586ebed6a210d0efcd41) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(docs): update Bitbucket Options token doc

- [#8125](https://github.com/electron-userland/electron-builder/pull/8125) [`c6c9d59e`](https://github.com/electron-userland/electron-builder/commit/c6c9d59e4cc8444ab847a14bf64364b065a384ee) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): use appInfo description as primary entry for FileDescription

- Updated dependencies [[`445911a7`](https://github.com/electron-userland/electron-builder/commit/445911a75f9efd6fe61e586ebed6a210d0efcd41)]:
  - builder-util-runtime@9.2.5-alpha.2
  - dmg-builder@25.0.0-alpha.3
  - electron-builder-squirrel-windows@25.0.0-alpha.3
  - builder-util@25.0.0-alpha.3
  - electron-publish@25.0.0-alpha.3

## 25.0.0-alpha.2

### Minor Changes

- [#8123](https://github.com/electron-userland/electron-builder/pull/8123) [`031d7d5b`](https://github.com/electron-userland/electron-builder/commit/031d7d5bdf911cb6dc4b0b108f82df44f4c2b224) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: add disableSanityCheckAsar to allow encrypted asars

- [#8120](https://github.com/electron-userland/electron-builder/pull/8120) [`00f46e6f`](https://github.com/electron-userland/electron-builder/commit/00f46e6f60a8a762a2094264c2f2473f0a6334be) Thanks [@beyondkmp](https://github.com/beyondkmp)! - feat: support `additionalLightArgs` for msi target

### Patch Changes

- [#8119](https://github.com/electron-userland/electron-builder/pull/8119) [`5277354c`](https://github.com/electron-userland/electron-builder/commit/5277354c2363e66f101e306716c669a4606152bd) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): update dependency typescript-json-schema to v0.63.0

- [#8124](https://github.com/electron-userland/electron-builder/pull/8124) [`e0292581`](https://github.com/electron-userland/electron-builder/commit/e02925818258954747188a5eb2ece5047452b89a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: move `disableSanityCheckPackage` to within `checkFileInPackage` to not bypass non-asar usage

- Updated dependencies []:
  - dmg-builder@25.0.0-alpha.2
  - electron-builder-squirrel-windows@25.0.0-alpha.2

## 25.0.0-alpha.1

### Minor Changes

- [#8112](https://github.com/electron-userland/electron-builder/pull/8112) [`9edfee6d`](https://github.com/electron-userland/electron-builder/commit/9edfee6da2de0cfedafebceef0dbfea1a0a17644) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: implementing electron/rebuild with config option `nativeRebuilder` default: `legacy` to support Yarn 3 (modes: `parallel` or `sequential`)

### Patch Changes

- Updated dependencies [[`3d4cc7ae`](https://github.com/electron-userland/electron-builder/commit/3d4cc7ae01c4f6154d6ea59726578b1ff99b9daf)]:
  - builder-util-runtime@9.2.5-alpha.1
  - builder-util@25.0.0-alpha.1
  - dmg-builder@25.0.0-alpha.1
  - electron-publish@25.0.0-alpha.1
  - electron-builder-squirrel-windows@25.0.0-alpha.1

## 24.13.4-alpha.0

### Patch Changes

- [#8110](https://github.com/electron-userland/electron-builder/pull/8110) [`fa7982f1`](https://github.com/electron-userland/electron-builder/commit/fa7982f19feddcb9479ff83af8db1974aea1f8d6) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: entering alpha release stage

- [#8101](https://github.com/electron-userland/electron-builder/pull/8101) [`9bcede88`](https://github.com/electron-userland/electron-builder/commit/9bcede88f2083d41266e48dfa712adc2d223bd7f) Thanks [@beyondkmp](https://github.com/beyondkmp)! - fix(mac): add retry mechanism in mac code signing for `electron/osx-sign`.

- Updated dependencies [[`fa7982f1`](https://github.com/electron-userland/electron-builder/commit/fa7982f19feddcb9479ff83af8db1974aea1f8d6)]:
  - builder-util@24.13.4-alpha.0
  - builder-util-runtime@9.2.5-alpha.0
  - dmg-builder@24.13.4-alpha.0
  - electron-builder-squirrel-windows@24.13.4-alpha.0
  - electron-publish@24.13.4-alpha.0

## 24.13.3

### Patch Changes

- [#8086](https://github.com/electron-userland/electron-builder/pull/8086) [`e6f1bebd`](https://github.com/electron-userland/electron-builder/commit/e6f1bebd96cbc54f7455cd9bd48bb1eadc5648f5) Thanks [@Allan-Kerr](https://github.com/Allan-Kerr)! - fix(msi): build emulated arm64 MSI installers as stopgap until electron-builder-binaries wix version is updated

- [#8090](https://github.com/electron-userland/electron-builder/pull/8090) [`2c147add`](https://github.com/electron-userland/electron-builder/commit/2c147addb09385008cf661c952e7ce390a254d8e) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): sign NSIS on mac

- [#8067](https://github.com/electron-userland/electron-builder/pull/8067) [`18340eef`](https://github.com/electron-userland/electron-builder/commit/18340eef6d8e9ee6efbf528508bac7972168bedb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(deb): soft symlink instead of hardlink to handle when /opt is on a separate partition

- Updated dependencies []:
  - dmg-builder@24.13.3
  - electron-builder-squirrel-windows@24.13.3

## 24.13.2

### Patch Changes

- [#8059](https://github.com/electron-userland/electron-builder/pull/8059) [`8f4acff3`](https://github.com/electron-userland/electron-builder/commit/8f4acff3c2d45c1cb07779bb3fe79644408ee387) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: execute %SYSTEMROOT% cmd.exe directly during NSIS installer

- [#8071](https://github.com/electron-userland/electron-builder/pull/8071) [`eb296c9b`](https://github.com/electron-userland/electron-builder/commit/eb296c9b2afd77db799eadd472f9ec22f6fc4354) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(pkg): provide `BundlePreInstallScriptPath` and/or `BundlePostInstallScriptPath` when a pre/postinstall script is provided to pkg installer

- [#8069](https://github.com/electron-userland/electron-builder/pull/8069) [`538dd86b`](https://github.com/electron-userland/electron-builder/commit/538dd86bf52f0091dbb1120bdd30f56dfdbd5747) Thanks [@lutzroeder](https://github.com/lutzroeder)! - fix: use `pathToFileUrl` for hooks for Windows ES module support

- [#8065](https://github.com/electron-userland/electron-builder/pull/8065) [`5681777a`](https://github.com/electron-userland/electron-builder/commit/5681777a808d49756f3a95d18cc589218be44878) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): only skip notarization step when `notarize` is explicitly false

- Updated dependencies []:
  - dmg-builder@24.13.2
  - electron-builder-squirrel-windows@24.13.2

## 24.13.1

### Patch Changes

- [#8052](https://github.com/electron-userland/electron-builder/pull/8052) [`6a4f605f`](https://github.com/electron-userland/electron-builder/commit/6a4f605f9ae1a1de02a8260ffe054f74fbd097a5) Thanks [@taozhou-glean](https://github.com/taozhou-glean)! - fix: add dmg-builder and squirrel-windows to peer dependency for pnpm

- [#8057](https://github.com/electron-userland/electron-builder/pull/8057) [`ccbb80de`](https://github.com/electron-userland/electron-builder/commit/ccbb80dea4b6146ea2d2186193a1f307096e4d1e) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: upgrading connected dependencies (typescript requires higher eslint version)

- Updated dependencies [[`ccbb80de`](https://github.com/electron-userland/electron-builder/commit/ccbb80dea4b6146ea2d2186193a1f307096e4d1e)]:
  - builder-util@24.13.1
  - builder-util-runtime@9.2.4
  - dmg-builder@24.13.1
  - electron-builder-squirrel-windows@24.13.1
  - electron-publish@24.13.1

## 24.13.0

### Minor Changes

- [#8043](https://github.com/electron-userland/electron-builder/pull/8043) [`bb4a8c09`](https://github.com/electron-userland/electron-builder/commit/bb4a8c09318045938bfff5a0d1db8f17f0fa4e8c) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: allow `onNodeModuleFile` to return a boolean to force include the package to be copied

### Patch Changes

- [#8042](https://github.com/electron-userland/electron-builder/pull/8042) [`63a00443`](https://github.com/electron-userland/electron-builder/commit/63a00443cf4bae9d7406f7e879ea607632da08b8) Thanks [@mmaietta](https://github.com/mmaietta)! - Attempt dynamically importing hook as a module if package.json `type=module`, if fail, fallback to default `require`

- [#8035](https://github.com/electron-userland/electron-builder/pull/8035) [`94677f3d`](https://github.com/electron-userland/electron-builder/commit/94677f3d70866582635c717b042194f0c75bbf01) Thanks [@davej](https://github.com/davej)! - fix(mac): merge `fileAssociations` with existing `CFBundleDocumentTypes` if defined in `mac.extendInfo`

- [#8022](https://github.com/electron-userland/electron-builder/pull/8022) [`9d1d1508`](https://github.com/electron-userland/electron-builder/commit/9d1d150896a763d3630418bf5be8fd3a070c0c40) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): Update mac notarize keychain env var to be optional

- Updated dependencies [[`f5340b73`](https://github.com/electron-userland/electron-builder/commit/f5340b732dc0a303743a2a924750e9861e3a345f)]:
  - electron-publish@24.13.0

## 24.12.0

### Minor Changes

- [#8002](https://github.com/electron-userland/electron-builder/pull/8002) [`adf97dcc`](https://github.com/electron-userland/electron-builder/commit/adf97dccd0146288ab482a261b749d67a458868a) Thanks [@scottnonnenberg-signal](https://github.com/scottnonnenberg-signal)! - mac: Support for a custom 'sign' action

### Patch Changes

- [#7978](https://github.com/electron-userland/electron-builder/pull/7978) [`27734100`](https://github.com/electron-userland/electron-builder/commit/277341000a87abaa65a7985854c06e88ed5938b9) Thanks [@mvitale1989](https://github.com/mvitale1989)! - Use ~ as pre-release separator for deb targets

- [#7998](https://github.com/electron-userland/electron-builder/pull/7998) [`61dfe7fb`](https://github.com/electron-userland/electron-builder/commit/61dfe7fbaa592785353348a16abd1525dcbfaf28) Thanks [@dbrnz](https://github.com/dbrnz)! - Use full path to macOS signing utilities

## 24.11.0

### Minor Changes

- [#7967](https://github.com/electron-userland/electron-builder/pull/7967) [`28e5b5dd`](https://github.com/electron-userland/electron-builder/commit/28e5b5ddb6bb2d77ef6847fc0c93e62c97174156) Thanks [@jmeinke](https://github.com/jmeinke)! - feat(nsis): add NsisOption to specify selectPerMachineByDefault

### Patch Changes

- [#7971](https://github.com/electron-userland/electron-builder/pull/7971) [`8803852c`](https://github.com/electron-userland/electron-builder/commit/8803852c7aadf56771f537dc33ffd51c14830f50) Thanks [@OrbitZore](https://github.com/OrbitZore)! - feat(archive): skip archive when destination file is already up to date

- [#7955](https://github.com/electron-userland/electron-builder/pull/7955) [`88e61bc4`](https://github.com/electron-userland/electron-builder/commit/88e61bc410fae8c0bea0b2029ee1347864af98ac) Thanks [@bayun2](https://github.com/bayun2)! - fix(win): product file name is too long causes the find process exe to fail

- [#7951](https://github.com/electron-userland/electron-builder/pull/7951) [`869c7e46`](https://github.com/electron-userland/electron-builder/commit/869c7e4652a5d5a3562e25723d6cedd622ab657b) Thanks [@bcomnes](https://github.com/bcomnes)! - fix: notarization with an apple API key

## 24.10.0

### Minor Changes

- [#7902](https://github.com/electron-userland/electron-builder/pull/7902) [`843d5017`](https://github.com/electron-userland/electron-builder/commit/843d5017f0303cf6d5a71564aad73dd15ca75d88) Thanks [@3v1n0](https://github.com/3v1n0)! - feat(snap): Use core20 as default base

- [#7936](https://github.com/electron-userland/electron-builder/pull/7936) [`664a09c4`](https://github.com/electron-userland/electron-builder/commit/664a09c4471f46a5b88be0b8e26f24b1a0b2bcc1) Thanks [@lutzroeder](https://github.com/lutzroeder)! - feat: Enable ESM support for hooks by using dynamic `import()` when `package.json` is set to type `module`.

## 24.9.4

### Patch Changes

- [#7930](https://github.com/electron-userland/electron-builder/pull/7930) [`e4d6be81`](https://github.com/electron-userland/electron-builder/commit/e4d6be81d80ce9de0c95288d4418bbb80f7902af) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: consolidating usages of `7zip-bin` to builder-util-runtime so as to execute `chmod` logic _always_

- [#7931](https://github.com/electron-userland/electron-builder/pull/7931) [`f7aacabd`](https://github.com/electron-userland/electron-builder/commit/f7aacabd9cc1b98e365134004aafa31566c7d801) Thanks [@mmaietta](https://github.com/mmaietta)! - Allowing `test.js` in compiled asar to allow testing mechanisms like Playwright

- [#7919](https://github.com/electron-userland/electron-builder/pull/7919) [`4e930a74`](https://github.com/electron-userland/electron-builder/commit/4e930a74d7c2e9b53d47e37997b444da95680a24) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: pull `resultOutputPath` from `CustomWindowsSignTaskConfiguration` (fixes: #7910)

- [#7929](https://github.com/electron-userland/electron-builder/pull/7929) [`0f439890`](https://github.com/electron-userland/electron-builder/commit/0f439890229431f02c7f86d5bf523e940e217657) Thanks [@jebibot](https://github.com/jebibot)! - fix macOS app signature when the name contains NFD-normalized characters

- [#7915](https://github.com/electron-userland/electron-builder/pull/7915) [`8b91d315`](https://github.com/electron-userland/electron-builder/commit/8b91d315727bfbac2ec2c2109f12aa92cf6f6c15) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(docs): Update docs to include `msi-wrapped` target

- Updated dependencies [[`e4d6be81`](https://github.com/electron-userland/electron-builder/commit/e4d6be81d80ce9de0c95288d4418bbb80f7902af)]:
  - builder-util@24.9.4
  - electron-publish@24.9.4

## 24.9.3

### Patch Changes

- [#7908](https://github.com/electron-userland/electron-builder/pull/7908) [`9fc51578`](https://github.com/electron-userland/electron-builder/commit/9fc5157879bfa380a78003ff13cdbc26b5e8fd23) Thanks [@Rychu-Pawel](https://github.com/Rychu-Pawel)! - fix: pass publish options to snap publisher

## 24.9.2

### Patch Changes

- [#7896](https://github.com/electron-userland/electron-builder/pull/7896) [`65817e0e`](https://github.com/electron-userland/electron-builder/commit/65817e0edc43a2e6707fab835b0bbe680bd0b1e4) Thanks [@dahchon](https://github.com/dahchon)! - fix notary with pure api key auth

- [#7901](https://github.com/electron-userland/electron-builder/pull/7901) [`f83f05f6`](https://github.com/electron-userland/electron-builder/commit/f83f05f6f24a36b96d0e0c7786e1a12e5c762389) Thanks [@jebibot](https://github.com/jebibot)! - fix codesign and DMG layout when productName or executableName contains Unicode

- [#7900](https://github.com/electron-userland/electron-builder/pull/7900) [`3b3a6989`](https://github.com/electron-userland/electron-builder/commit/3b3a69895f0caa3870219bc0bec7420de81a07ed) Thanks [@jebibot](https://github.com/jebibot)! - fix macOS app with exectuableName different from productName

## 24.9.1

### Patch Changes

- [#7885](https://github.com/electron-userland/electron-builder/pull/7885) [`3c266271`](https://github.com/electron-userland/electron-builder/commit/3c26627182a660b6f22c1fa8eb22c714f014783f) Thanks [@mifi](https://github.com/mifi)! - docs: update notarization docs in schema

- [#7886](https://github.com/electron-userland/electron-builder/pull/7886) [`d7e39f05`](https://github.com/electron-userland/electron-builder/commit/d7e39f05c55287ea32fd0f978ecb41078931d6b6) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): pass in correct notarize options

- [#7884](https://github.com/electron-userland/electron-builder/pull/7884) [`6fa8a27f`](https://github.com/electron-userland/electron-builder/commit/6fa8a27f9dd406c289f608c664c93b6ed9d1a9ee) Thanks [@mifi](https://github.com/mifi)! - fix: mac notarization issue checking password

## 24.9.0

### Minor Changes

- [#7861](https://github.com/electron-userland/electron-builder/pull/7861) [`906ffb1f`](https://github.com/electron-userland/electron-builder/commit/906ffb1fcebe6aef4dc6c6a3fab10aa7d9378c3f) Thanks [@mifi](https://github.com/mifi)! - feat: allow api key and keychain to be provided for mac notarization

### Patch Changes

- [#7875](https://github.com/electron-userland/electron-builder/pull/7875) [`9883ab60`](https://github.com/electron-userland/electron-builder/commit/9883ab60687b67c858b16f09eea6f8af76cf01b0) Thanks [@achim-k](https://github.com/achim-k)! - fix: flatpak build fails due to too large icons

## 24.8.1

### Patch Changes

- [#7829](https://github.com/electron-userland/electron-builder/pull/7829) [`1af7447e`](https://github.com/electron-userland/electron-builder/commit/1af7447edf47303de03ca2924727c78118161c60) Thanks [@lutzroeder](https://github.com/lutzroeder)! - fix(deps): Update 7zip-bin to support Windows on ARM

- [#7838](https://github.com/electron-userland/electron-builder/pull/7838) [`87eae1cc`](https://github.com/electron-userland/electron-builder/commit/87eae1cc2f85f034f1543840b20d56e89a23c0df) Thanks [@mifi](https://github.com/mifi)! - fix: don't notarize mas builds

- Updated dependencies [[`db424e8e`](https://github.com/electron-userland/electron-builder/commit/db424e8e876e6ac1985668bf78bd52a02824dd7f), [`1af7447e`](https://github.com/electron-userland/electron-builder/commit/1af7447edf47303de03ca2924727c78118161c60), [`db424e8e`](https://github.com/electron-userland/electron-builder/commit/db424e8e876e6ac1985668bf78bd52a02824dd7f)]:
  - builder-util-runtime@9.2.3
  - builder-util@24.8.1
  - electron-publish@24.8.1

## 24.8.0

### Minor Changes

- [#7828](https://github.com/electron-userland/electron-builder/pull/7828) [`7c7db837`](https://github.com/electron-userland/electron-builder/commit/7c7db837bdf650228594a30114975f1581c37130) Thanks [@BrandonXLF](https://github.com/BrandonXLF)! - fix: support executableName in main config

### Patch Changes

- [#7813](https://github.com/electron-userland/electron-builder/pull/7813) [`f2a1f1ee`](https://github.com/electron-userland/electron-builder/commit/f2a1f1ee9a1387eb183b9f3b0dfcca29c7891bd1) Thanks [@jgresham](https://github.com/jgresham)! - minor addition to docs for snap. add snap recommended core22 option.

- [#7831](https://github.com/electron-userland/electron-builder/pull/7831) [`6e41480e`](https://github.com/electron-userland/electron-builder/commit/6e41480e6221693f6fec46ae813d513935e05f66) Thanks [@vespasianvs](https://github.com/vespasianvs)! - fix(nsis): display product names with an `&` properly

- [#7814](https://github.com/electron-userland/electron-builder/pull/7814) [`549d07b0`](https://github.com/electron-userland/electron-builder/commit/549d07b0a04b8686cf4998dc102edad390ddd09a) Thanks [@jgresham](https://github.com/jgresham)! - minor addition to docs for snap publishing. add snapcraft link to local and cd auth options

- [#7798](https://github.com/electron-userland/electron-builder/pull/7798) [`526e075e`](https://github.com/electron-userland/electron-builder/commit/526e075edddf908b9688e108a18fbb76e6f047be) Thanks [@iffy](https://github.com/iffy)! - fix: run nsis and portable builds sequentially. fixes #7791

- Updated dependencies [[`549d07b0`](https://github.com/electron-userland/electron-builder/commit/549d07b0a04b8686cf4998dc102edad390ddd09a)]:
  - builder-util-runtime@9.2.2
  - builder-util@24.8.0
  - electron-publish@24.8.0

## 24.7.0

### Minor Changes

- [#7790](https://github.com/electron-userland/electron-builder/pull/7790) [`1a412f4d`](https://github.com/electron-userland/electron-builder/commit/1a412f4d07304fcd0404ac04b5085ffd394db6cf) Thanks [@xianyunleo](https://github.com/xianyunleo)! - feat: add customUnWelcomePage macro for NSIS installers

### Patch Changes

- [#7797](https://github.com/electron-userland/electron-builder/pull/7797) [`efd48dc0`](https://github.com/electron-userland/electron-builder/commit/efd48dc07bdc12894e1494136448176dc8a6c4bb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Extract `NotarizeNotaryOptions` and `NotarizeLegacyOptions` to explicitly define required vars

- [#7792](https://github.com/electron-userland/electron-builder/pull/7792) [`84906bc8`](https://github.com/electron-userland/electron-builder/commit/84906bc899c1b6ad2a9ec9bb9a249849e05133b5) Thanks [@dkaser](https://github.com/dkaser)! - fix: exclude electron-builder.env from app to avoid packaging env secrets

- [#7763](https://github.com/electron-userland/electron-builder/pull/7763) [`0cb19132`](https://github.com/electron-userland/electron-builder/commit/0cb1913272c0cf24603233e2033d8fc3f33cb26d) Thanks [@NewSilen](https://github.com/NewSilen)! - fix: expand macro for ${version}/.icon-ico/ dir on Window's installers

## 24.6.5

### Patch Changes

- [#7744](https://github.com/electron-userland/electron-builder/pull/7744) [`4fc7a3c3`](https://github.com/electron-userland/electron-builder/commit/4fc7a3c3b857380bcbdd2a10e26989e3b1af50a2) Thanks [@Koppel-Zhou](https://github.com/Koppel-Zhou)! - fix(mac): fix errors using native modules that require rebuild when both mas and mac targets are specified

## 24.6.4

### Patch Changes

- [#7736](https://github.com/electron-userland/electron-builder/pull/7736) [`445b7f5d`](https://github.com/electron-userland/electron-builder/commit/445b7f5d066781f3938fd6bcaca1d9a12f5b0eeb) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: updating @electron/osx-sign to latest version to handle preAutoEntitlements

- [#7707](https://github.com/electron-userland/electron-builder/pull/7707) [`4517d97f`](https://github.com/electron-userland/electron-builder/commit/4517d97f48d822f446c48937df4b542a638fcab6) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): updating @electron notarize, osx-sign, and universal packages and pinning versions

- [#7715](https://github.com/electron-userland/electron-builder/pull/7715) [`66bef0f7`](https://github.com/electron-userland/electron-builder/commit/66bef0f7f1a0371ff924d29ed5453f9b3222c1ab) Thanks [@guohaolay](https://github.com/guohaolay)! - fix: Only schedule upload for unique files after `afterAllArtifactBuild`

## 24.6.3

### Patch Changes

- [#7685](https://github.com/electron-userland/electron-builder/pull/7685) [`78448af0`](https://github.com/electron-userland/electron-builder/commit/78448af062e2ce70c1eb590c05cce01919933e26) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow explicit configuration on what additional files to sign. Do not sign .node files by default

## 24.6.2

### Patch Changes

- [#7679](https://github.com/electron-userland/electron-builder/pull/7679) [`f5d23ef4`](https://github.com/electron-userland/electron-builder/commit/f5d23ef4edce6096759a3e25dfe453366ab72da2) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: add back missing `createLazyProductionDeps` that was missed during revert

## 24.6.1

### Patch Changes

- [#7668](https://github.com/electron-userland/electron-builder/pull/7668) [`9cfd35d5`](https://github.com/electron-userland/electron-builder/commit/9cfd35d5ad320255d88be67530ce5fe6e832f862) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: reverting migration to electron-rebuild to resolve native prebuilt modules issue

## 24.6.0

### Minor Changes

- [#7642](https://github.com/electron-userland/electron-builder/pull/7642) [`2717282c`](https://github.com/electron-userland/electron-builder/commit/2717282cbff0dc0b6dee7e5af1fa0ecfcff1d5bf) Thanks [@taozhou-glean](https://github.com/taozhou-glean)! - feat: Added support for overriding ‘preAutoEntitlements’ for electron/osx-sign

### Patch Changes

- [#7643](https://github.com/electron-userland/electron-builder/pull/7643) [`5fec6864`](https://github.com/electron-userland/electron-builder/commit/5fec686412b23614bf17f76d03fecc66c220ac99) Thanks [@taozhou-glean](https://github.com/taozhou-glean)! - fix: use nullish coalescing operator for hardenedRuntime default value

- [#7648](https://github.com/electron-userland/electron-builder/pull/7648) [`84ed3ff1`](https://github.com/electron-userland/electron-builder/commit/84ed3ff123b5ae92cd3350d64677434f9b397b76) Thanks [@l3m0nqu1z](https://github.com/l3m0nqu1z)! - fix: re-enable changeDir step for assisted, perMachine installs

## 24.5.2

### Patch Changes

- [#7630](https://github.com/electron-userland/electron-builder/pull/7630) [`37db080f`](https://github.com/electron-userland/electron-builder/commit/37db080ffabf546132d278ff69532b0558ad0a41) Thanks [@m4rch3n1ng](https://github.com/m4rch3n1ng)! - fix(linux): make semver pre-release versions valid for `"pacman"` and `"rpm"` target

## 24.5.1

### Patch Changes

- [#7629](https://github.com/electron-userland/electron-builder/pull/7629) [`285aa766`](https://github.com/electron-userland/electron-builder/commit/285aa766c2675448689f2e465b6fa2b2acacdbc6) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: use electron/rebuild Rebuilder directly for cross-platform builds

- [#7622](https://github.com/electron-userland/electron-builder/pull/7622) [`46524169`](https://github.com/electron-userland/electron-builder/commit/46524169cefbfa18e342d7fa19e79e710aae848e) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(mac): use Identity `hash` instead of `name` if it exists

## 24.5.0

### Minor Changes

- [#7609](https://github.com/electron-userland/electron-builder/pull/7609) [`99f49cf7`](https://github.com/electron-userland/electron-builder/commit/99f49cf7a86afa33d35652ffc6329fefed2e5f75) Thanks [@panther7](https://github.com/panther7)! - Added env variable for 7z filter

### Patch Changes

- [#7603](https://github.com/electron-userland/electron-builder/pull/7603) [`f464e3ee`](https://github.com/electron-userland/electron-builder/commit/f464e3ee6b8a6330a9be2961afaaec150777f91c) Thanks [@GabrielNSD](https://github.com/GabrielNSD)! - fix: Allow building MAS and dmg targets with different appId

- [#7552](https://github.com/electron-userland/electron-builder/pull/7552) [`e3fc9b54`](https://github.com/electron-userland/electron-builder/commit/e3fc9b544cc8c6728ffd77a45408d6e0e87dbb46) Thanks [@p2004a](https://github.com/p2004a)! - fix(nsis): Ensure application name sub-folder on fresh installs.

- Updated dependencies [[`4dce3718`](https://github.com/electron-userland/electron-builder/commit/4dce3718abd75b8d0e29f37f6ba0ee1e76353c65)]:
  - builder-util@24.5.0
  - electron-publish@24.5.0

## 24.4.0

### Minor Changes

- [#7558](https://github.com/electron-userland/electron-builder/pull/7558) [`54c85374`](https://github.com/electron-userland/electron-builder/commit/54c85374790f7a8e0dc520a20c716b4afe69be20) Thanks [@t3chguy](https://github.com/t3chguy)! - Add ability to specify recommended deb dependencies

### Patch Changes

- [#7529](https://github.com/electron-userland/electron-builder/pull/7529) [`60eb5558`](https://github.com/electron-userland/electron-builder/commit/60eb55584d82cc72d6d546e1a51198d3e4b91ad3) Thanks [@NoahAndrews](https://github.com/NoahAndrews)! - When using the msiWrapped target, allow the nsis target to be capitalized in the configuration file

- [#7568](https://github.com/electron-userland/electron-builder/pull/7568) [`c9d20db9`](https://github.com/electron-userland/electron-builder/commit/c9d20db964cce991dab137ec0105d40d8eacd95c) Thanks [@t3chguy](https://github.com/t3chguy)! - Fix missing @types dependencies for output d.ts files

- Updated dependencies [[`c9d20db9`](https://github.com/electron-userland/electron-builder/commit/c9d20db964cce991dab137ec0105d40d8eacd95c)]:
  - builder-util@24.4.0
  - electron-publish@24.4.0

## 24.3.0

### Minor Changes

- [#7531](https://github.com/electron-userland/electron-builder/pull/7531) [`0db9c66f`](https://github.com/electron-userland/electron-builder/commit/0db9c66f0fff9a482d34aeaafaf11f542b786bf8) Thanks [@inickvel](https://github.com/inickvel)! - Display "Space required" text for NSIS installer

### Patch Changes

- [#7560](https://github.com/electron-userland/electron-builder/pull/7560) [`592570b7`](https://github.com/electron-userland/electron-builder/commit/592570b72e7fc5caab6352805eadf149c637c420) Thanks [@davej](https://github.com/davej)! - chore: Update `@electron/rebuild`

- [#7557](https://github.com/electron-userland/electron-builder/pull/7557) [`22bc9370`](https://github.com/electron-userland/electron-builder/commit/22bc93707ca9af1b6be487f91589813e392726a2) Thanks [@t3chguy](https://github.com/t3chguy)! - Update link to fpm docs

- Updated dependencies [[`dab3aeba`](https://github.com/electron-userland/electron-builder/commit/dab3aeba2240ead4300c8fdb35e3d9c16b04a23d), [`0db9c66f`](https://github.com/electron-userland/electron-builder/commit/0db9c66f0fff9a482d34aeaafaf11f542b786bf8)]:
  - builder-util-runtime@9.2.1
  - builder-util@24.3.0
  - electron-publish@24.3.0

## 24.2.1

### Patch Changes

- [#7541](https://github.com/electron-userland/electron-builder/pull/7541) [`a4888ac4`](https://github.com/electron-userland/electron-builder/commit/a4888ac490e4e5d3783858d27acd487b2b8444fd) Thanks [@yannickm95](https://github.com/yannickm95)! - Update `@electron/rebuild` to version `^3.2.11` and account for the new folder structure of the package.

- [#7501](https://github.com/electron-userland/electron-builder/pull/7501) [`e83dc814`](https://github.com/electron-userland/electron-builder/commit/e83dc814725f543c6b51721fdbfee83158d35084) Thanks [@markizano](https://github.com/markizano)! - Use `update-alternatives` when available.

  ## What is changing?

  Test for `update-alternatives` in DEB based installations and use this whenever possible.
  In this way, middleware and downstream projects and users can specify binaries of their
  own priority that would override this programs' configured executable.

  ## Why is this changing?

  Personally, I don't want apps running as myself or a privileged user in my system.
  For this. I have a shell that is executed to drop permissions first, then execute the
  selected software.
  Electron apps don't conform to this since they link directly rather than using a linking
  system.

  This change is to ensure that system is used before resorting to direct links.

  ## How should this be consumed?

  Simply update as normal and this package will switch to using update-alternatives.
  This will allow middleware and end-users to better control the active executable.

## 24.2.0

### Minor Changes

- [#7516](https://github.com/electron-userland/electron-builder/pull/7516) [`1533501f`](https://github.com/electron-userland/electron-builder/commit/1533501f999b364b656cdaa2048a1a7fd5e7c361) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Moved `electronLanguages` to global config to support win/linux

## 24.1.3

### Patch Changes

- [#7519](https://github.com/electron-userland/electron-builder/pull/7519) [`abf37039`](https://github.com/electron-userland/electron-builder/commit/abf370395f45e4005f12131c532325a1e3232309) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: "Can't reconcile two non-macho files" due to `disablePreGypCopy` functionality in new electron/rebuild integration

## 24.1.2

### Patch Changes

- [#7511](https://github.com/electron-userland/electron-builder/pull/7511) [`16283cca`](https://github.com/electron-userland/electron-builder/commit/16283ccaf5788b1a60c28f6d1424f72eebecea46) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: utilizing frameworkInfo as primary manner of fetching electron version for installation. (fixes: #7494)

- Updated dependencies [[`d4c90b67`](https://github.com/electron-userland/electron-builder/commit/d4c90b676aa22c745de4129f98453b97f264805c)]:
  - builder-util@24.1.2
  - electron-publish@24.1.2

## 24.1.1

### Patch Changes

- [#7495](https://github.com/electron-userland/electron-builder/pull/7495) [`91f86aed`](https://github.com/electron-userland/electron-builder/commit/91f86aed093a78cd43e60126ebd48fa88ce7727a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: removing ffmpeg dependency due to dependency vulnerability

## 24.1.0

### Minor Changes

- [#7477](https://github.com/electron-userland/electron-builder/pull/7477) [`1dd26cc6`](https://github.com/electron-userland/electron-builder/commit/1dd26cc646c1a9708ff880920319bdaad17d20ba) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Adding new `downloadAlternateFFmpeg` option to download non-proprietary ffmpeg library

### Patch Changes

- [`2a6662eb`](https://github.com/electron-userland/electron-builder/commit/2a6662eb9fe5473bc348828a96311978b7c42855) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: missing quote syntax error in nsis uninstaller

- [#7491](https://github.com/electron-userland/electron-builder/pull/7491) [`c1deace1`](https://github.com/electron-userland/electron-builder/commit/c1deace1de707faacb02ae49cfaa59d60ab6ac06) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: updating SignOptions to leverage `optionsForFile` for entitlements

- Updated dependencies [[`1342f872`](https://github.com/electron-userland/electron-builder/commit/1342f872f98229cf6c31069253fcf0f435bfd9df)]:
  - builder-util@24.1.0
  - electron-publish@24.1.0

## 24.0.0

### Major Changes

- [#7198](https://github.com/electron-userland/electron-builder/pull/7198) [`a2ce9a77`](https://github.com/electron-userland/electron-builder/commit/a2ce9a77c04868e9c01ad76b10955499f1f42eb3) Thanks [@fangpenlin](https://github.com/fangpenlin)! - Extending `linux` executableArgs option to be utilized for Snap target

- [#7320](https://github.com/electron-userland/electron-builder/pull/7320) [`2852cb56`](https://github.com/electron-userland/electron-builder/commit/2852cb56a337709f8b7f0bcbf92b034ec8a07e7f) Thanks [@filfreire](https://github.com/filfreire)! - Add base option for snapcraft

- [#7388](https://github.com/electron-userland/electron-builder/pull/7388) [`1cb8f50c`](https://github.com/electron-userland/electron-builder/commit/1cb8f50c3551b398e20b798aba0c60bb34860b49) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(BREAKING): Execute `afterSign` hook only when signing is completed, otherwise skip

- [#7196](https://github.com/electron-userland/electron-builder/pull/7196) [`5616f23c`](https://github.com/electron-userland/electron-builder/commit/5616f23ce3d03a4e71c7b7bd515ec958b1631b8b) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Migrate to electron-rebuild for handling native dependencies

- [#7361](https://github.com/electron-userland/electron-builder/pull/7361) [`f9f23bef`](https://github.com/electron-userland/electron-builder/commit/f9f23bef64efd429f6dfd1ec81f2d73927f63a8e) Thanks [@filfreire](https://github.com/filfreire)! - Remove spctl check from Mac notarization step

- [#7378](https://github.com/electron-userland/electron-builder/pull/7378) [`db69a187`](https://github.com/electron-userland/electron-builder/commit/db69a1875d219310b3050b35cdc46c20ec45cc04) Thanks [@filfreire](https://github.com/filfreire)! - Remove extra adapter field if core22 is set as base for snapcraft

### Minor Changes

- [#7373](https://github.com/electron-userland/electron-builder/pull/7373) [`9700c753`](https://github.com/electron-userland/electron-builder/commit/9700c75331e7d8de4efd257d8774b8c2a422538b) Thanks [@indutny-signal](https://github.com/indutny-signal)! - feat: optional vendor information in releaseInfo

- [#7351](https://github.com/electron-userland/electron-builder/pull/7351) [`1e8dad8b`](https://github.com/electron-userland/electron-builder/commit/1e8dad8bc58f53780c9fac3b0c48e248a8b5467c) Thanks [@filfreire](https://github.com/filfreire)! - Update MacOS signOptions on macPackager

- [#7314](https://github.com/electron-userland/electron-builder/pull/7314) [`cc1ddabd`](https://github.com/electron-userland/electron-builder/commit/cc1ddabd45f239ee06fde9b2d1534467908791fa) Thanks [@lbestftr](https://github.com/lbestftr)! - added the accelerate option to handle accelerated s3 buckets

- [#7310](https://github.com/electron-userland/electron-builder/pull/7310) [`00d0dbc2`](https://github.com/electron-userland/electron-builder/commit/00d0dbc2d74fbac3e9ce7a046427c1e1d9a11301) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: integrating @electron/notarize into mac signing flow

- [#7251](https://github.com/electron-userland/electron-builder/pull/7251) [`45a0f82a`](https://github.com/electron-userland/electron-builder/commit/45a0f82ac3a14fedfb03880fb43d525a51cec864) Thanks [@ptol](https://github.com/ptol)! - feat(nsis): add ShutdownBlockReasonCreate for blocking Windowns Shutdown alert/prompt

- [#7060](https://github.com/electron-userland/electron-builder/pull/7060) [`1d130012`](https://github.com/electron-userland/electron-builder/commit/1d130012737e77b57c8923fcc0e6ad2cbc5da0e8) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Introducing deb and rpm auto-updates as beta feature

- [#7180](https://github.com/electron-userland/electron-builder/pull/7180) [`edb28c09`](https://github.com/electron-userland/electron-builder/commit/edb28c093ab251470e9f1579cd58b4f2ed89e21d) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: enabling typescript config files (i.e. electron-builder.ts)

### Patch Changes

- [#7174](https://github.com/electron-userland/electron-builder/pull/7174) [`0f9865dc`](https://github.com/electron-userland/electron-builder/commit/0f9865dc0775f9d80d3bd64cf3e2131be3ae9acb) Thanks [@faern](https://github.com/faern)! - Allow non-semver version formats on Windows

- [#7382](https://github.com/electron-userland/electron-builder/pull/7382) [`bb376875`](https://github.com/electron-userland/electron-builder/commit/bb37687540aa254bce6a92a86c56b606cc16f2be) Thanks [@radex](https://github.com/radex)! - fix: Allow MAS builds to be unsigned if `identity: null` is explicitly passed

- [#7383](https://github.com/electron-userland/electron-builder/pull/7383) [`e5748b3d`](https://github.com/electron-userland/electron-builder/commit/e5748b3df35676cf6e411c6c47fc4fc56e0a26f2) Thanks [@radex](https://github.com/radex)! - fix: MAS builds should respect arch suffix per `defaultArch` config

- [#7215](https://github.com/electron-userland/electron-builder/pull/7215) [`0d3b87f7`](https://github.com/electron-userland/electron-builder/commit/0d3b87f7b89eb2e8f43613acec0e7e057bca88ab) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Using electron-rebuild for finding project root for native node addons to correctly handle monorepo setups

- [`45c07e3e`](https://github.com/electron-userland/electron-builder/commit/45c07e3e063e89a6f8a82e8ae5ef7a2453ff161a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: enable signing of .node modules in order to support WDAC

- [#7362](https://github.com/electron-userland/electron-builder/pull/7362) [`93930cf0`](https://github.com/electron-userland/electron-builder/commit/93930cf0b04b60896835e1d9feeab20722cd1b98) Thanks [@onucsecu2](https://github.com/onucsecu2)! - docs: replaced 'access token' with 'app password' from BitbucketOptions

- [#7407](https://github.com/electron-userland/electron-builder/pull/7407) [`a3387309`](https://github.com/electron-userland/electron-builder/commit/a3387309f0297cb824926bd7fa5cb653da9f24ca) Thanks [@ghost1face](https://github.com/ghost1face)! - feat: Allow for NSIS windows installer to be wrapped in an MSI

- [#7339](https://github.com/electron-userland/electron-builder/pull/7339) [`8f94978c`](https://github.com/electron-userland/electron-builder/commit/8f94978c41d63e9fb4aa70a1df67f25804fdaf84) Thanks [@zanzara](https://github.com/zanzara)! - fix: add missing html extension for multi language license files in nsis target

- [#7387](https://github.com/electron-userland/electron-builder/pull/7387) [`aeffe080`](https://github.com/electron-userland/electron-builder/commit/aeffe080e07f11057134947e09021cd9d6712935) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: reset `GYP_MSVS_VERSION` for multi-arch builds before `beforePack`

- [#7431](https://github.com/electron-userland/electron-builder/pull/7431) [`eb842f7f`](https://github.com/electron-userland/electron-builder/commit/eb842f7faee3a261635fb3e59230e09c98840e40) Thanks [@nsrCodes](https://github.com/nsrCodes)! - fix packager: return success status from doSign function calls

- [#7306](https://github.com/electron-userland/electron-builder/pull/7306) [`01c67910`](https://github.com/electron-userland/electron-builder/commit/01c679107435c6afd0b2de8c44d3f140d20c5577) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: Update dependencies per audit/outdated

- [#7188](https://github.com/electron-userland/electron-builder/pull/7188) [`3816d4f3`](https://github.com/electron-userland/electron-builder/commit/3816d4f30371345def83a0667d67648790259605) Thanks [@taratatach](https://github.com/taratatach)! - docs: Warn users not to disable zip for macos if using auto-update

- [#7275](https://github.com/electron-userland/electron-builder/pull/7275) [`5668dc20`](https://github.com/electron-userland/electron-builder/commit/5668dc204b83ae0c1edf79a4998f41292007d230) Thanks [@Mstrodl](https://github.com/Mstrodl)! - Fixes a bug where signtool might not be used in a windows VM

- [#7432](https://github.com/electron-userland/electron-builder/pull/7432) [`4d3fdfcf`](https://github.com/electron-userland/electron-builder/commit/4d3fdfcfe5c6b75cdb8fa8e89f6169c986949bcb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: report the correct status result when `doSign` exits early from macPackager and winPackager. Updated function definition to return `Promise<boolean>` to properly flag intellisense

- [#7213](https://github.com/electron-userland/electron-builder/pull/7213) [`17863671`](https://github.com/electron-userland/electron-builder/commit/1786367194272dff90e63d0a43f3ad5c3cc151f0) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): Updating dependencies and fixing `pnpm audit` with dependency overrides

- [#7297](https://github.com/electron-userland/electron-builder/pull/7297) [`9ce74482`](https://github.com/electron-userland/electron-builder/commit/9ce74482ef0f4abc1206dc96dca559eb9f03d50c) Thanks [@t3chguy](https://github.com/t3chguy)! - fix(app-builder-lib): export missing TS types

- [#7214](https://github.com/electron-userland/electron-builder/pull/7214) [`53327d51`](https://github.com/electron-userland/electron-builder/commit/53327d51101b83641ece9f497577c3ac93d3e91d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(dep): upgrading typescript and eslint dependencies

- [#7327](https://github.com/electron-userland/electron-builder/pull/7327) [`973a0048`](https://github.com/electron-userland/electron-builder/commit/973a0048b46b8367864241a903453f927c158304) Thanks [@gbodeen](https://github.com/gbodeen)! - fix: Ensure parent directories of symlinks are created when copied directory only contains symlinks

- [#7352](https://github.com/electron-userland/electron-builder/pull/7352) [`c08db0a9`](https://github.com/electron-userland/electron-builder/commit/c08db0a92b5e251229a424c1c00559086d860dde) Thanks [@michaelwbarry](https://github.com/michaelwbarry)! - fix: re-add `--identifier` to mac pkg build to address issue #7348

- Updated dependencies [[`cc1ddabd`](https://github.com/electron-userland/electron-builder/commit/cc1ddabd45f239ee06fde9b2d1534467908791fa), [`93930cf0`](https://github.com/electron-userland/electron-builder/commit/93930cf0b04b60896835e1d9feeab20722cd1b98), [`01c67910`](https://github.com/electron-userland/electron-builder/commit/01c679107435c6afd0b2de8c44d3f140d20c5577), [`4d3fdfcf`](https://github.com/electron-userland/electron-builder/commit/4d3fdfcfe5c6b75cdb8fa8e89f6169c986949bcb), [`17863671`](https://github.com/electron-userland/electron-builder/commit/1786367194272dff90e63d0a43f3ad5c3cc151f0), [`c21e3b37`](https://github.com/electron-userland/electron-builder/commit/c21e3b37e0dd064c12dbd38065a548441d7c5a9e), [`53327d51`](https://github.com/electron-userland/electron-builder/commit/53327d51101b83641ece9f497577c3ac93d3e91d)]:
  - builder-util-runtime@9.2.0
  - builder-util@24.0.0
  - electron-publish@24.0.0

## 24.0.0-alpha.13

### Patch Changes

- [#7432](https://github.com/electron-userland/electron-builder/pull/7432) [`4d3fdfcf`](https://github.com/electron-userland/electron-builder/commit/4d3fdfcfe5c6b75cdb8fa8e89f6169c986949bcb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: report the correct status result when `doSign` exits early from macPackager and winPackager. Updated function definition to return `Promise<boolean>` to properly flag intellisense

- Updated dependencies [[`4d3fdfcf`](https://github.com/electron-userland/electron-builder/commit/4d3fdfcfe5c6b75cdb8fa8e89f6169c986949bcb)]:
  - builder-util@24.0.0-alpha.13
  - electron-publish@24.0.0-alpha.13

## 24.0.0-alpha.12

### Patch Changes

- [`45c07e3e`](https://github.com/electron-userland/electron-builder/commit/45c07e3e063e89a6f8a82e8ae5ef7a2453ff161a) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: enable signing of .node modules in order to support WDAC

- [#7407](https://github.com/electron-userland/electron-builder/pull/7407) [`a3387309`](https://github.com/electron-userland/electron-builder/commit/a3387309f0297cb824926bd7fa5cb653da9f24ca) Thanks [@ghost1face](https://github.com/ghost1face)! - feat: Allow for NSIS windows installer to be wrapped in an MSI

## 24.0.0-alpha.11

### Major Changes

- [#7388](https://github.com/electron-userland/electron-builder/pull/7388) [`1cb8f50c`](https://github.com/electron-userland/electron-builder/commit/1cb8f50c3551b398e20b798aba0c60bb34860b49) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(BREAKING): Execute `afterSign` hook only when signing is completed, otherwise skip

- [#7378](https://github.com/electron-userland/electron-builder/pull/7378) [`db69a187`](https://github.com/electron-userland/electron-builder/commit/db69a1875d219310b3050b35cdc46c20ec45cc04) Thanks [@filfreire](https://github.com/filfreire)! - Remove extra adapter field if core22 is set as base for snapcraft

### Minor Changes

- [#7373](https://github.com/electron-userland/electron-builder/pull/7373) [`9700c753`](https://github.com/electron-userland/electron-builder/commit/9700c75331e7d8de4efd257d8774b8c2a422538b) Thanks [@indutny-signal](https://github.com/indutny-signal)! - feat: optional vendor information in releaseInfo

### Patch Changes

- [#7382](https://github.com/electron-userland/electron-builder/pull/7382) [`bb376875`](https://github.com/electron-userland/electron-builder/commit/bb37687540aa254bce6a92a86c56b606cc16f2be) Thanks [@radex](https://github.com/radex)! - fix: Allow MAS builds to be unsigned if `identity: null` is explicitly passed

- [#7383](https://github.com/electron-userland/electron-builder/pull/7383) [`e5748b3d`](https://github.com/electron-userland/electron-builder/commit/e5748b3df35676cf6e411c6c47fc4fc56e0a26f2) Thanks [@radex](https://github.com/radex)! - fix: MAS builds should respect arch suffix per `defaultArch` config

- [#7362](https://github.com/electron-userland/electron-builder/pull/7362) [`93930cf0`](https://github.com/electron-userland/electron-builder/commit/93930cf0b04b60896835e1d9feeab20722cd1b98) Thanks [@onucsecu2](https://github.com/onucsecu2)! - docs: replaced 'access token' with 'app password' from BitbucketOptions

- [#7387](https://github.com/electron-userland/electron-builder/pull/7387) [`aeffe080`](https://github.com/electron-userland/electron-builder/commit/aeffe080e07f11057134947e09021cd9d6712935) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: reset `GYP_MSVS_VERSION` for multi-arch builds before `beforePack`

- Updated dependencies [[`93930cf0`](https://github.com/electron-userland/electron-builder/commit/93930cf0b04b60896835e1d9feeab20722cd1b98)]:
  - builder-util-runtime@9.2.0-alpha.3
  - builder-util@24.0.0-alpha.11
  - electron-publish@24.0.0-alpha.11

## 24.0.0-alpha.10

### Major Changes

- [#7361](https://github.com/electron-userland/electron-builder/pull/7361) [`f9f23bef`](https://github.com/electron-userland/electron-builder/commit/f9f23bef64efd429f6dfd1ec81f2d73927f63a8e) Thanks [@filfreire](https://github.com/filfreire)! - Remove spctl check from Mac notarization step

## 24.0.0-alpha.9

### Minor Changes

- [#7351](https://github.com/electron-userland/electron-builder/pull/7351) [`1e8dad8b`](https://github.com/electron-userland/electron-builder/commit/1e8dad8bc58f53780c9fac3b0c48e248a8b5467c) Thanks [@filfreire](https://github.com/filfreire)! - Update MacOS signOptions on macPackager

### Patch Changes

- [#7339](https://github.com/electron-userland/electron-builder/pull/7339) [`8f94978c`](https://github.com/electron-userland/electron-builder/commit/8f94978c41d63e9fb4aa70a1df67f25804fdaf84) Thanks [@zanzara](https://github.com/zanzara)! - fix: add missing html extension for multi language license files in nsis target

- [#7327](https://github.com/electron-userland/electron-builder/pull/7327) [`973a0048`](https://github.com/electron-userland/electron-builder/commit/973a0048b46b8367864241a903453f927c158304) Thanks [@gbodeen](https://github.com/gbodeen)! - fix: Ensure parent directories of symlinks are created when copied directory only contains symlinks

- [#7352](https://github.com/electron-userland/electron-builder/pull/7352) [`c08db0a9`](https://github.com/electron-userland/electron-builder/commit/c08db0a92b5e251229a424c1c00559086d860dde) Thanks [@michaelwbarry](https://github.com/michaelwbarry)! - fix: re-add `--identifier` to mac pkg build to address issue #7348

## 24.0.0-alpha.8

### Major Changes

- [#7320](https://github.com/electron-userland/electron-builder/pull/7320) [`2852cb56`](https://github.com/electron-userland/electron-builder/commit/2852cb56a337709f8b7f0bcbf92b034ec8a07e7f) Thanks [@filfreire](https://github.com/filfreire)! - Add base option for snapcraft

### Minor Changes

- [#7314](https://github.com/electron-userland/electron-builder/pull/7314) [`cc1ddabd`](https://github.com/electron-userland/electron-builder/commit/cc1ddabd45f239ee06fde9b2d1534467908791fa) Thanks [@lbestftr](https://github.com/lbestftr)! - added the accelerate option to handle accelerated s3 buckets

### Patch Changes

- Updated dependencies [[`cc1ddabd`](https://github.com/electron-userland/electron-builder/commit/cc1ddabd45f239ee06fde9b2d1534467908791fa)]:
  - builder-util-runtime@9.2.0-alpha.2
  - builder-util@24.0.0-alpha.8
  - electron-publish@24.0.0-alpha.8

## 24.0.0-alpha.7

### Minor Changes

- [#7310](https://github.com/electron-userland/electron-builder/pull/7310) [`00d0dbc2`](https://github.com/electron-userland/electron-builder/commit/00d0dbc2d74fbac3e9ce7a046427c1e1d9a11301) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: integrating @electron/notarize into mac signing flow

## 24.0.0-alpha.6

### Patch Changes

- [#7306](https://github.com/electron-userland/electron-builder/pull/7306) [`01c67910`](https://github.com/electron-userland/electron-builder/commit/01c679107435c6afd0b2de8c44d3f140d20c5577) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: Update dependencies per audit/outdated

- Updated dependencies [[`01c67910`](https://github.com/electron-userland/electron-builder/commit/01c679107435c6afd0b2de8c44d3f140d20c5577)]:
  - builder-util-runtime@9.1.2-alpha.1
  - builder-util@24.0.0-alpha.6
  - electron-publish@24.0.0-alpha.6

## 24.0.0-alpha.5

### Minor Changes

- [#7060](https://github.com/electron-userland/electron-builder/pull/7060) [`1d130012`](https://github.com/electron-userland/electron-builder/commit/1d130012737e77b57c8923fcc0e6ad2cbc5da0e8) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Introducing deb and rpm auto-updates as beta feature

### Patch Changes

- [#7297](https://github.com/electron-userland/electron-builder/pull/7297) [`9ce74482`](https://github.com/electron-userland/electron-builder/commit/9ce74482ef0f4abc1206dc96dca559eb9f03d50c) Thanks [@t3chguy](https://github.com/t3chguy)! - fix(app-builder-lib): export missing TS types

## 24.0.0-alpha.4

### Minor Changes

- [#7251](https://github.com/electron-userland/electron-builder/pull/7251) [`45a0f82a`](https://github.com/electron-userland/electron-builder/commit/45a0f82ac3a14fedfb03880fb43d525a51cec864) Thanks [@ptol](https://github.com/ptol)! - feat(nsis): add ShutdownBlockReasonCreate for blocking Windowns Shutdown alert/prompt

### Patch Changes

- [#7275](https://github.com/electron-userland/electron-builder/pull/7275) [`5668dc20`](https://github.com/electron-userland/electron-builder/commit/5668dc204b83ae0c1edf79a4998f41292007d230) Thanks [@Mstrodl](https://github.com/Mstrodl)! - Fixes a bug where signtool might not be used in a windows VM

- Updated dependencies [[`c21e3b37`](https://github.com/electron-userland/electron-builder/commit/c21e3b37e0dd064c12dbd38065a548441d7c5a9e)]:
  - electron-publish@24.0.0-alpha.4

## 24.0.0-alpha.3

### Patch Changes

- [#7213](https://github.com/electron-userland/electron-builder/pull/7213) [`17863671`](https://github.com/electron-userland/electron-builder/commit/1786367194272dff90e63d0a43f3ad5c3cc151f0) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(deps): Updating dependencies and fixing `pnpm audit` with dependency overrides

- Updated dependencies [[`17863671`](https://github.com/electron-userland/electron-builder/commit/1786367194272dff90e63d0a43f3ad5c3cc151f0)]:
  - builder-util@24.0.0-alpha.3
  - electron-publish@24.0.0-alpha.3

## 24.0.0-alpha.2

### Patch Changes

- [#7215](https://github.com/electron-userland/electron-builder/pull/7215) [`0d3b87f7`](https://github.com/electron-userland/electron-builder/commit/0d3b87f7b89eb2e8f43613acec0e7e057bca88ab) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Using electron-rebuild for finding project root for native node addons to correctly handle monorepo setups

* [#7214](https://github.com/electron-userland/electron-builder/pull/7214) [`53327d51`](https://github.com/electron-userland/electron-builder/commit/53327d51101b83641ece9f497577c3ac93d3e91d) Thanks [@mmaietta](https://github.com/mmaietta)! - chore(dep): upgrading typescript and eslint dependencies

* Updated dependencies [[`53327d51`](https://github.com/electron-userland/electron-builder/commit/53327d51101b83641ece9f497577c3ac93d3e91d)]:
  - builder-util-runtime@9.1.2-alpha.0
  - builder-util@24.0.0-alpha.2
  - electron-publish@24.0.0-alpha.2

## 24.0.0-alpha.1

### Patch Changes

- [#7174](https://github.com/electron-userland/electron-builder/pull/7174) [`0f9865dc`](https://github.com/electron-userland/electron-builder/commit/0f9865dc0775f9d80d3bd64cf3e2131be3ae9acb) Thanks [@faern](https://github.com/faern)! - Allow non-semver version formats on Windows

## 24.0.0-alpha.0

### Major Changes

- [#7198](https://github.com/electron-userland/electron-builder/pull/7198) [`a2ce9a77`](https://github.com/electron-userland/electron-builder/commit/a2ce9a77c04868e9c01ad76b10955499f1f42eb3) Thanks [@fangpenlin](https://github.com/fangpenlin)! - Extending `linux` executableArgs option to be utilized for Snap target

* [#7196](https://github.com/electron-userland/electron-builder/pull/7196) [`5616f23c`](https://github.com/electron-userland/electron-builder/commit/5616f23ce3d03a4e71c7b7bd515ec958b1631b8b) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Migrate to electron-rebuild for handling native dependencies

### Minor Changes

- [#7180](https://github.com/electron-userland/electron-builder/pull/7180) [`edb28c09`](https://github.com/electron-userland/electron-builder/commit/edb28c093ab251470e9f1579cd58b4f2ed89e21d) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: enabling typescript config files (i.e. electron-builder.ts)

### Patch Changes

- [#7188](https://github.com/electron-userland/electron-builder/pull/7188) [`3816d4f3`](https://github.com/electron-userland/electron-builder/commit/3816d4f30371345def83a0667d67648790259605) Thanks [@taratatach](https://github.com/taratatach)! - docs: Warn users not to disable zip for macos if using auto-update

## 23.6.0

### Minor Changes

- [#7141](https://github.com/electron-userland/electron-builder/pull/7141) [`d71a5790`](https://github.com/electron-userland/electron-builder/commit/d71a5790a94cd56b6e033b656b4892ec31f14b9d) Thanks [@moulinierf](https://github.com/moulinierf)! - feat: add nsis option to remove the default uninstall welcome page

### Patch Changes

- [#7142](https://github.com/electron-userland/electron-builder/pull/7142) [`9338097a`](https://github.com/electron-userland/electron-builder/commit/9338097a9f6754dee8d87185154eaa7d9cffdec8) Thanks [@hrueger](https://github.com/hrueger)! - fix: formatting of Code in the MacOS PKG docs

- Updated dependencies [[`4583273e`](https://github.com/electron-userland/electron-builder/commit/4583273ebe5cabfd1c14f647dc9edb7bff3c3bf3)]:
  - builder-util@23.6.0
  - electron-publish@23.6.0

## 23.5.1

### Patch Changes

- [#7110](https://github.com/electron-userland/electron-builder/pull/7110) [`0a7025e5`](https://github.com/electron-userland/electron-builder/commit/0a7025e5184e3333d077db1f7e782d6a768ecdea) Thanks [@MikeJerred](https://github.com/MikeJerred)! - fix: strip extra fields out that are not allowed when creating snap.yaml (#7104)

* [#7120](https://github.com/electron-userland/electron-builder/pull/7120) [`740c4114`](https://github.com/electron-userland/electron-builder/commit/740c41146f875feaa730d18f8353b11416dab1e0) Thanks [@cjeonguk](https://github.com/cjeonguk)! - fix(docs): typo of docs/generated/NsisOptions.md.

- [#7119](https://github.com/electron-userland/electron-builder/pull/7119) [`323618f7`](https://github.com/electron-userland/electron-builder/commit/323618f79108a8bb829dc1e84e933ace90940010) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: allow CSC_LINK to have a mime-type prefix that is stripped when converting it to a p12 for signing

## 23.5.0

### Minor Changes

- [#7075](https://github.com/electron-userland/electron-builder/pull/7075) [`8166267d`](https://github.com/electron-userland/electron-builder/commit/8166267d487cd26b154e28cf60d89102a487a353) Thanks [@davej](https://github.com/davej)! - Allow explicit `buildNumber` in config. `buildNumber` will take precedence over any environment variables (#6945)

### Patch Changes

- [#7097](https://github.com/electron-userland/electron-builder/pull/7097) [`e78a65c4`](https://github.com/electron-userland/electron-builder/commit/e78a65c46a55f794da2dd0d2f6e838f8421174b9) Thanks [@AxelTerizaki](https://github.com/AxelTerizaki)! - chore: Add documentation details to entitlement option for macOS configurations

* [#7089](https://github.com/electron-userland/electron-builder/pull/7089) [`a1d86fd7`](https://github.com/electron-userland/electron-builder/commit/a1d86fd75bbc7b252403c16966430a2e3562205d) Thanks [@jeanfbrito](https://github.com/jeanfbrito)! - fix: Swaps order of Apple certificate selection to fix publishing the MAS package on Mac Apple Store. (#7040)

* Updated dependencies [[`1023a93e`](https://github.com/electron-userland/electron-builder/commit/1023a93e92eaa26bf33b52edda5b22e56ed1ec18), [`8166267d`](https://github.com/electron-userland/electron-builder/commit/8166267d487cd26b154e28cf60d89102a487a353)]:
  - builder-util-runtime@9.1.1
  - builder-util@23.5.0
  - electron-publish@23.5.0

## 23.4.0

### Minor Changes

- [#7028](https://github.com/electron-userland/electron-builder/pull/7028) [`e7179b57`](https://github.com/electron-userland/electron-builder/commit/e7179b57bdba192acfdb439c03099e6629e98f6a) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Adding timeout to publisher config for api requests and uploads

### Patch Changes

- Updated dependencies [[`e7179b57`](https://github.com/electron-userland/electron-builder/commit/e7179b57bdba192acfdb439c03099e6629e98f6a)]:
  - builder-util-runtime@9.1.0
  - builder-util@23.4.0
  - electron-publish@23.4.0

## 23.3.3

### Patch Changes

- Updated dependencies [[`98d3a636`](https://github.com/electron-userland/electron-builder/commit/98d3a6361d500e85e443ee292529c27f0b4a0b59)]:
  - builder-util@23.3.3
  - electron-publish@23.3.3

## 23.3.2

### Patch Changes

- [#6996](https://github.com/electron-userland/electron-builder/pull/6996) [`53015253`](https://github.com/electron-userland/electron-builder/commit/53015253939f450468a6d8e0405697ea70c2a138) Thanks [@titus-anromedonn](https://github.com/titus-anromedonn)! - fix: Wrap the nsProcess.nsh include in a !ifndef in case it has already been imported in a custom install script

## 23.3.1

### Patch Changes

- [#6989](https://github.com/electron-userland/electron-builder/pull/6989) [`7ad5101b`](https://github.com/electron-userland/electron-builder/commit/7ad5101b4a72df411b76cc500a6a0dca85bf6540) Thanks [@ezekg](https://github.com/ezekg)! - Fix issue where, upon publishing a new release, electron-builder would attempt to create the same release for each artifact in parallel, resulting in conflict errors.

* [#6990](https://github.com/electron-userland/electron-builder/pull/6990) [`c3407a20`](https://github.com/electron-userland/electron-builder/commit/c3407a202d4dc1599b2cb90a7ff3d56e8e32309e) Thanks [@ezekg](https://github.com/ezekg)! - Fix release conflicts for Keygen publisher when releases share the same version across open/licensed products.

## 23.3.0

### Minor Changes

- [#6941](https://github.com/electron-userland/electron-builder/pull/6941) [`14503ceb`](https://github.com/electron-userland/electron-builder/commit/14503ceb99c1a31c54a261a1ae60a34980f36a50) Thanks [@ezekg](https://github.com/ezekg)! - Upgrade Keygen publisher/updater integration to API version v1.1.

### Patch Changes

- [#6964](https://github.com/electron-userland/electron-builder/pull/6964) [`b0e1b6f8`](https://github.com/electron-userland/electron-builder/commit/b0e1b6f8af95bc371c0bc91df65965f3f60f3a87) Thanks [@geovie](https://github.com/geovie)! - fix: nsis-web target set APP_PACKAGE_URL_IS_INCOMPLETE

* [#6970](https://github.com/electron-userland/electron-builder/pull/6970) [`28c07b43`](https://github.com/electron-userland/electron-builder/commit/28c07b4392161732ee221dbb3f3a3633899cfa33) Thanks [@csett86](https://github.com/csett86)! - fix(mas): Allow signing with "3rd Party Mac Developer Application"

- [#6960](https://github.com/electron-userland/electron-builder/pull/6960) [`6e90c845`](https://github.com/electron-userland/electron-builder/commit/6e90c8459111ec046b91f8ae5da1990af0bbe942) Thanks [@tkleinke](https://github.com/tkleinke)! - fix(nsis): fix typo in German installer message

* [#6961](https://github.com/electron-userland/electron-builder/pull/6961) [`4c867aa0`](https://github.com/electron-userland/electron-builder/commit/4c867aa017a7ce2bf88138634b6d1e9a3bf34854) Thanks [@aripollak](https://github.com/aripollak)! - fix: Optionally allow removing DISABLE_WAYLAND flag for snaps

- [#6956](https://github.com/electron-userland/electron-builder/pull/6956) [`4e905046`](https://github.com/electron-userland/electron-builder/commit/4e905046e632b396735b78618fbc01331448f088) Thanks [@regentcid434](https://github.com/regentcid434)! - fix(mac): allow Mac Developer certs for non Mac App Store builds

* [#6983](https://github.com/electron-userland/electron-builder/pull/6983) [`adeaa347`](https://github.com/electron-userland/electron-builder/commit/adeaa347c03b8947b0812ecef23398c0822646bb) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: regenerate schema.json for `x64ArchFiles` in mac universal options

* Updated dependencies [[`adeaa347`](https://github.com/electron-userland/electron-builder/commit/adeaa347c03b8947b0812ecef23398c0822646bb), [`8ffd9d42`](https://github.com/electron-userland/electron-builder/commit/8ffd9d42d89634be76fd4554f659f2b2512f2081)]:
  - builder-util-runtime@9.0.3
  - builder-util@23.3.0
  - electron-publish@23.3.0

## 23.2.0

### Minor Changes

- [#6913](https://github.com/electron-userland/electron-builder/pull/6913) [`f3a56ef6`](https://github.com/electron-userland/electron-builder/commit/f3a56ef6f8132e0a7cc18ec58d1d6103683916dd) Thanks [@obra](https://github.com/obra)! - Expose electron/universal's new "x64ArchFiles" option to allow building universal binaries with single-architecture dependencies

### Patch Changes

- [#6909](https://github.com/electron-userland/electron-builder/pull/6909) [`0b6db59e`](https://github.com/electron-userland/electron-builder/commit/0b6db59ec10dfe05903f29d6790972f55746bef7) Thanks [@ezekg](https://github.com/ezekg)! - Pin Keygen publisher/updater integration to API version v1.0.

## 23.1.0

### Minor Changes

- [#6887](https://github.com/electron-userland/electron-builder/pull/6887) [`4d590d30`](https://github.com/electron-userland/electron-builder/commit/4d590d302f6c3baacf9dabf338904fef337960a6) Thanks [@schetle](https://github.com/schetle)! - add afterPack call after macOS universal package is created

### Patch Changes

- [#6878](https://github.com/electron-userland/electron-builder/pull/6878) [`2ece89a0`](https://github.com/electron-userland/electron-builder/commit/2ece89a08e7fb74a11ba3d0f5980b2a57c8b34ad) Thanks [@genezys](https://github.com/genezys)! - Fix MSI build target to support ampersands in the product name

* [#6892](https://github.com/electron-userland/electron-builder/pull/6892) [`5589eec7`](https://github.com/electron-userland/electron-builder/commit/5589eec797c2b2550e228ffaa7fb052ffde33947) Thanks [@KaminoRyo](https://github.com/KaminoRyo)! - docs: Improved CONTIRUBTING.md

- [#6827](https://github.com/electron-userland/electron-builder/pull/6827) [`fa72861f`](https://github.com/electron-userland/electron-builder/commit/fa72861f6cd2de97d191f1b2bbfddc6edf48ab6d) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): change strings, add translations

* [#6868](https://github.com/electron-userland/electron-builder/pull/6868) [`13b078af`](https://github.com/electron-userland/electron-builder/commit/13b078af8c567d05bbd4bb24db44f38388af4e92) Thanks [@KaminoRyo](https://github.com/KaminoRyo)! - refactor(nsis): make ambiguous types strict for nsis DEFINES

## 23.0.9

### Patch Changes

- [#6817](https://github.com/electron-userland/electron-builder/pull/6817) [`2860d132`](https://github.com/electron-userland/electron-builder/commit/2860d132fc837813627e6508e05b18ed5e5dedfc) Thanks [@rainbean](https://github.com/rainbean)! - fix: incompatible Windows sign tool in end user environment. Unify code logic to give end-user a chance to assign correct signtool.exe path with environment variable

- Updated dependencies [[`e9ba7500`](https://github.com/electron-userland/electron-builder/commit/e9ba75005dda39f03c04e37a5d46a1bbe634c189), [`9dc13ba2`](https://github.com/electron-userland/electron-builder/commit/9dc13ba2c1e7a852d3f743833f1bde17b62f1806), [`d3452b04`](https://github.com/electron-userland/electron-builder/commit/d3452b0427cb45035f6ed7f1266691db4accd5c4)]:
  - electron-publish@23.0.9
  - builder-util@23.0.9

## 23.0.8

### Patch Changes

- [#6813](https://github.com/electron-userland/electron-builder/pull/6813) [`7af4c226`](https://github.com/electron-userland/electron-builder/commit/7af4c226af9f7759092cbd9d2c63d85e0c54ad43) Thanks [@mmaietta](https://github.com/mmaietta)! - chore: Update dependencies and audit

- Updated dependencies [[`7af4c226`](https://github.com/electron-userland/electron-builder/commit/7af4c226af9f7759092cbd9d2c63d85e0c54ad43)]:
  - builder-util-runtime@9.0.2
  - builder-util@23.0.8
  - electron-publish@23.0.8

## 23.0.7

### Patch Changes

- [#6793](https://github.com/electron-userland/electron-builder/pull/6793) [`85a3e559`](https://github.com/electron-userland/electron-builder/commit/85a3e5595e64346514dd7f5fade42e3632a18ee0) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): cleanup temporary 7z folder before the last resort extraction. Fix last resort extraction exiting early.

* [#6787](https://github.com/electron-userland/electron-builder/pull/6787) [`eb456a87`](https://github.com/electron-userland/electron-builder/commit/eb456a87b0603dcc0e6d777c2b8e1c2e7b64d3a6) Thanks [@HwangTaehyun](https://github.com/HwangTaehyun)! - If window service needs to run installer for update, the installer must have admin previlege. Electron-updater detects whether elevating or not using isAdminRightsRequired in update-info.json. And this isAdminRightsRequired true option should be added to latest.yml using nsis's packElevateHelper option

- [#6791](https://github.com/electron-userland/electron-builder/pull/6791) [`95910f87`](https://github.com/electron-userland/electron-builder/commit/95910f87195f501eadda95c52cfa8e1816d211b6) Thanks [@devinbinnie](https://github.com/devinbinnie)! - feat: Use tar instead of 7zip to preserve file permissions in tar.gz packages

## 23.0.6

### Patch Changes

- [`9a7ed436`](https://github.com/electron-userland/electron-builder/commit/9a7ed4360618e540810337c5f02d99cd2a9b8441) - chore: updating dependency tree

- Updated dependencies [[`9a7ed436`](https://github.com/electron-userland/electron-builder/commit/9a7ed4360618e540810337c5f02d99cd2a9b8441)]:
  - builder-util@23.0.6
  - builder-util-runtime@9.0.1
  - electron-publish@23.0.6

## 23.0.5

### Patch Changes

- [#6775](https://github.com/electron-userland/electron-builder/pull/6775) [`e9a87a73`](https://github.com/electron-userland/electron-builder/commit/e9a87a738ceb2b9e14cbc85b4c62e11edab3d0cf) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(app-builder-lib): Overriding `additionalProperties` to allow electron-builder's schema validator to read `publish.requestHeaders`

## 23.0.4

### Patch Changes

- [#6772](https://github.com/electron-userland/electron-builder/pull/6772) [`e8613523`](https://github.com/electron-userland/electron-builder/commit/e86135236908961b1269708ca645a66c7ff19287) Thanks [@lowfront](https://github.com/lowfront)! - fix(app-builder-lib): change slash to backslash in NSIS's APP_PACKAGE_NAME

* [#6771](https://github.com/electron-userland/electron-builder/pull/6771) [`e6c2a629`](https://github.com/electron-userland/electron-builder/commit/e6c2a629839184d4f9d3fa99b580d8c96911ea65) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): specify full path to system's find

- [#6750](https://github.com/electron-userland/electron-builder/pull/6750) [`370f84bb`](https://github.com/electron-userland/electron-builder/commit/370f84bb2f32f28c374b63e1c795e4850f971274) Thanks [@bradrees](https://github.com/bradrees)! - fix (app-builder-lib): bump @electron/universal to 1.2.1

## 23.0.3

### Patch Changes

- [#6729](https://github.com/electron-userland/electron-builder/pull/6729) [`0a308469`](https://github.com/electron-userland/electron-builder/commit/0a308469f269dc5294f29f2c422d9936175c0880) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Change DEBUG_LOGGING env var for nsis installers as part of `customNsisBinary` config. Fixes #6715

## 23.0.2

### Patch Changes

- [#6682](https://github.com/electron-userland/electron-builder/pull/6682) [`e6312cb5`](https://github.com/electron-userland/electron-builder/commit/e6312cb54e5d957289d5c07b506491fcaea9e334) Thanks [@karliatto](https://github.com/karliatto)! - fix(signing): Include swiftshader in signing directories for windows

* [#6692](https://github.com/electron-userland/electron-builder/pull/6692) [`93181a78`](https://github.com/electron-userland/electron-builder/commit/93181a78f2893ea4929aea8878343336931b3a04) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(app-builder-lib): export missing TS types

* Updated dependencies [[`5ffbe1e2`](https://github.com/electron-userland/electron-builder/commit/5ffbe1e2994b95aaccdc36d05a876db2cb5b28a3)]:
  - builder-util@23.0.2
  - electron-publish@23.0.2

## 23.0.1

### Patch Changes

- [#6660](https://github.com/electron-userland/electron-builder/pull/6660) [`4c6d1546`](https://github.com/electron-userland/electron-builder/commit/4c6d1546d4942aa9d9a93b7309e8ed279f6378d2) Thanks [@mifi](https://github.com/mifi)! - Fix error thrown due to duplicated signing of user-defined binaries on mac when resolving relative path

## 23.0.0

### Major Changes

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - Breaking changes
  Removing Bintray support since it was sunset. Ref: https://jfrog.com/blog/into-the-sunset-bintray-jcenter-gocenter-and-chartcenter/
  Fail-fast for windows signature verification failures. Adding `-LiteralPath` to update file path to disregard injected wildcards
  Force strip path separators for backslashes on Windows during update process
  Force authentication for local mac squirrel update server

  Fixes:
  fix(nsis): Adding --INPUTCHARSET to makensis. (#4898 #6232 #6259)

  Adding additional details to error console logging

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - BREAKING CHANGE: remove MSI option `iconId`

### Minor Changes

- [#6578](https://github.com/electron-userland/electron-builder/pull/6578) [`81132a85`](https://github.com/electron-userland/electron-builder/commit/81132a857b24bfdb01fc44eba75fc89fa2885545) Thanks [@indutny-signal](https://github.com/indutny-signal)! - feat: use `mergeASARs` API by @electron/universal

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(msi): support assisted installer for MSI target

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(msi): add fileAssociation support for MSI target

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(mac): ElectronAsarIntegrity in electron@15

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - Default to LZO compression for snap packages.
  This greatly improves cold startup performance (https://snapcraft.io/blog/why-lzo-was-chosen-as-the-new-compression-method).
  LZO has already been adopted by most desktop-oriented snaps outside of the Electron realm.

  For the rare case where developers prefer a smaller file size (XZ) to vastly improved decompression performance (LZO), provided an option to override the default compression method.

  Consumers do not need to update their configuration unless they specifically want to stick to XZ compression.

### Patch Changes

- [#6625](https://github.com/electron-userland/electron-builder/pull/6625) [`c561af81`](https://github.com/electron-userland/electron-builder/commit/c561af810d5de52bec57709cbaebca2ac92c55fc) Thanks [@DanielMcAssey](https://github.com/DanielMcAssey)! - fix(packager): wait for event before starting an upload

* [#6551](https://github.com/electron-userland/electron-builder/pull/6551) [`7b2a5e1f`](https://github.com/electron-userland/electron-builder/commit/7b2a5e1f19921e9da4aaaea8c01c78740f29f9dd) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): use revertible rmdir on update

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): iconId sometimes containing invalid characters, and iconId config option being ignored.
  fix(msi): change the fallback value for generated MSI Ids to a unique string for the product.

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(msi): MSI fails to install when deployed machine-wide via GPO

- [#6547](https://github.com/electron-userland/electron-builder/pull/6547) [`bea51d6a`](https://github.com/electron-userland/electron-builder/commit/bea51d6a8bb828d9b34734908f13b667aa55b0e9) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): Prevent partial updates from happening

* [#6598](https://github.com/electron-userland/electron-builder/pull/6598) [`70c35176`](https://github.com/electron-userland/electron-builder/commit/70c35176e452ee3159196edabaf685337a09cb82) Thanks [@baparham](https://github.com/baparham)! - chore(app-builder-lib): update electron-osx-sign from 0.5.0 to 0.6.0

* Updated dependencies [[`39da9edd`](https://github.com/electron-userland/electron-builder/commit/39da9edd2df5c147ef2d868f022484a8b2e0466a), [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222), [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222)]:
  - electron-publish@23.0.0
  - builder-util@23.0.0
  - builder-util-runtime@9.0.0

## 23.0.0-alpha.4

### Patch Changes

- [#6625](https://github.com/electron-userland/electron-builder/pull/6625) [`c561af81`](https://github.com/electron-userland/electron-builder/commit/c561af810d5de52bec57709cbaebca2ac92c55fc) Thanks [@DanielMcAssey](https://github.com/DanielMcAssey)! - fix(packager): wait for event before starting an upload

## 23.0.0-alpha.3

### Patch Changes

- [#6598](https://github.com/electron-userland/electron-builder/pull/6598) [`70c35176`](https://github.com/electron-userland/electron-builder/commit/70c35176e452ee3159196edabaf685337a09cb82) Thanks [@baparham](https://github.com/baparham)! - chore(app-builder-lib): update electron-osx-sign from 0.5.0 to 0.6.0

## 23.0.0-alpha.2

### Minor Changes

- [#6578](https://github.com/electron-userland/electron-builder/pull/6578) [`81132a85`](https://github.com/electron-userland/electron-builder/commit/81132a857b24bfdb01fc44eba75fc89fa2885545) Thanks [@indutny-signal](https://github.com/indutny-signal)! - feat: use `mergeASARs` API by @electron/universal

## 23.0.0-alpha.1

### Patch Changes

- Updated dependencies [[`39da9edd`](https://github.com/electron-userland/electron-builder/commit/39da9edd2df5c147ef2d868f022484a8b2e0466a)]:
  - electron-publish@23.0.0-alpha.1

## 23.0.0-alpha.0

### Major Changes

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - Breaking changes
  Removing Bintray support since it was sunset. Ref: https://jfrog.com/blog/into-the-sunset-bintray-jcenter-gocenter-and-chartcenter/
  Fail-fast for windows signature verification failures. Adding `-LiteralPath` to update file path to disregard injected wildcards
  Force strip path separators for backslashes on Windows during update process
  Force authentication for local mac squirrel update server

  Fixes:
  fix(nsis): Adding --INPUTCHARSET to makensis. (#4898 #6232 #6259)

  Adding additional details to error console logging

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - BREAKING CHANGE: remove MSI option `iconId`

### Minor Changes

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(msi): support assisted installer for MSI target

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(msi): add fileAssociation support for MSI target

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - feat(mac): ElectronAsarIntegrity in electron@15

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - Default to LZO compression for snap packages.
  This greatly improves cold startup performance (https://snapcraft.io/blog/why-lzo-was-chosen-as-the-new-compression-method).
  LZO has already been adopted by most desktop-oriented snaps outside of the Electron realm.

  For the rare case where developers prefer a smaller file size (XZ) to vastly improved decompression performance (LZO), provided an option to override the default compression method.

  Consumers do not need to update their configuration unless they specifically want to stick to XZ compression.

### Patch Changes

- [#6551](https://github.com/electron-userland/electron-builder/pull/6551) [`7b2a5e1f`](https://github.com/electron-userland/electron-builder/commit/7b2a5e1f19921e9da4aaaea8c01c78740f29f9dd) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): use revertible rmdir on update

* [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(win): iconId sometimes containing invalid characters, and iconId config option being ignored.
  fix(msi): change the fallback value for generated MSI Ids to a unique string for the product.

- [#6556](https://github.com/electron-userland/electron-builder/pull/6556) [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(msi): MSI fails to install when deployed machine-wide via GPO

* [#6547](https://github.com/electron-userland/electron-builder/pull/6547) [`bea51d6a`](https://github.com/electron-userland/electron-builder/commit/bea51d6a8bb828d9b34734908f13b667aa55b0e9) Thanks [@indutny-signal](https://github.com/indutny-signal)! - fix(nsis): Prevent partial updates from happening

* Updated dependencies [[`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222), [`a138a86f`](https://github.com/electron-userland/electron-builder/commit/a138a86fb7b59098f5dac0c0a6b59c034eb9b222)]:
  - builder-util@23.0.0-alpha.0
  - builder-util-runtime@9.0.0-alpha.0
  - electron-publish@23.0.0-alpha.0

## 22.14.13

### Patch Changes

- Updated dependencies [[`f7b38698`](https://github.com/electron-userland/electron-builder/commit/f7b386986ec30f7e4cd3e3f68e078a773940a51c)]:
  - builder-util@22.14.13
  - electron-publish@22.14.13

## 22.14.12

### Patch Changes

- Updated dependencies [[`344bb232`](https://github.com/electron-userland/electron-builder/commit/344bb232d71e608b881a04fc98dca0858e42ddfc)]:
  - electron-publish@22.14.12

## 22.14.11

### Patch Changes

- [#6472](https://github.com/electron-userland/electron-builder/pull/6472) [`e3d06afa`](https://github.com/electron-userland/electron-builder/commit/e3d06afae1236d44e4b6e670b453b260b1f74d84) Thanks [@I-Otsuki](https://github.com/I-Otsuki)! - fix(nsis): Ignore other users processes when installing for only current user
  Closes #6104

## 22.14.10

### Patch Changes

- [#6449](https://github.com/electron-userland/electron-builder/pull/6449) [`df7a4255`](https://github.com/electron-userland/electron-builder/commit/df7a4255d219aea7a1236fd5693f7c13460099ad) Thanks [@saadshahd](https://github.com/saadshahd)! - Enable channel alternation for github publishing provider.

## 22.14.9

### Patch Changes

- [#6450](https://github.com/electron-userland/electron-builder/pull/6450) [`661a6522`](https://github.com/electron-userland/electron-builder/commit/661a6522520e9ea59549cb7e18986fcfb58e873a) Thanks [@robertpatrick](https://github.com/robertpatrick)! - fix(nsis): fix per-machine installs to properly elevate during silent install/updates

## 22.14.8

### Patch Changes

- [#6447](https://github.com/electron-userland/electron-builder/pull/6447) [`d20bcf0c`](https://github.com/electron-userland/electron-builder/commit/d20bcf0cea4e4cb49aab08f820131a2d6b083a2c) Thanks [@mmaietta](https://github.com/mmaietta)! - fix(nsis): downgrade nsis from v3.0.4.2 to v3.0.4.1 due to (#6334)

## 22.14.7

### Patch Changes

- Updated dependencies [[`04a84352`](https://github.com/electron-userland/electron-builder/commit/04a84352b2b3fbb3c54533a8428bfd103df0af21)]:
  - builder-util@22.14.7
  - electron-publish@22.14.7

## 22.14.6

### Patch Changes

- [#6384](https://github.com/electron-userland/electron-builder/pull/6384) [`5468c188`](https://github.com/electron-userland/electron-builder/commit/5468c188f30f65352ca651e1f5fa9f8915c48c6b) Thanks [@sohobloo](https://github.com/sohobloo)! - fix(linux): If linux executableArgs already contains one of the mutually exclusive(%f / %u / %F / %U) code，don't append %U.

* [#6402](https://github.com/electron-userland/electron-builder/pull/6402) [`f41d5f39`](https://github.com/electron-userland/electron-builder/commit/f41d5f397ade8f6199d56bb4275b05a0a0e65bca) Thanks [@zcbenz](https://github.com/zcbenz)! - fix: Since node-gyp >= 8.4.0, building modules for old versions of Electron requires passing --force-process-config due to them lacking a valid config.gypi in their headers.

  See also nodejs/node-gyp#2497.

- [#6400](https://github.com/electron-userland/electron-builder/pull/6400) [`66ca625f`](https://github.com/electron-userland/electron-builder/commit/66ca625f892329fd7bedf52fddc6659ec83b7cd3) Thanks [@jbool24](https://github.com/jbool24)! - refactor: update Bitbucket publisher to have optional config options for Token and Username (Bitbucket Private Repos)

- Updated dependencies [[`66ca625f`](https://github.com/electron-userland/electron-builder/commit/66ca625f892329fd7bedf52fddc6659ec83b7cd3)]:
  - builder-util-runtime@8.9.2
  - builder-util@22.14.6
  - electron-publish@22.14.6

## 22.14.5

### Patch Changes

- [#6333](https://github.com/electron-userland/electron-builder/pull/6333) [`54ee4e72`](https://github.com/electron-userland/electron-builder/commit/54ee4e72c5db859b9a00104179786567a0e977ff) Thanks [@lutzroeder](https://github.com/lutzroeder)! - fix: SnapStoreOptions required properties (#6327)

- Updated dependencies [[`54ee4e72`](https://github.com/electron-userland/electron-builder/commit/54ee4e72c5db859b9a00104179786567a0e977ff)]:
  - builder-util-runtime@8.9.1
  - builder-util@22.14.5
  - electron-publish@22.14.5

## 22.14.4

### Patch Changes

- [#6308](https://github.com/electron-userland/electron-builder/pull/6308) [`fce1a1fa`](https://github.com/electron-userland/electron-builder/commit/fce1a1fab66e3f5cd741a4cecc4af8377aea9dd8) Thanks [@sr258](https://github.com/sr258)! - The filename of the app icon in macOS is now always 'icon.icns' instead of a derivate of the product name. The reason for this change is that macOS doesn't display icons with non-ASCII characters in their names, which is quite possible in languages other than English.

* [#6287](https://github.com/electron-userland/electron-builder/pull/6287) [`10b47273`](https://github.com/electron-userland/electron-builder/commit/10b47273c32c32df17dfb910feb4a7704c83da91) Thanks [@nonesand](https://github.com/nonesand)! - fix: add appCannotBeClosed text for zh_CN

- [#6300](https://github.com/electron-userland/electron-builder/pull/6300) [`b7e4c382`](https://github.com/electron-userland/electron-builder/commit/b7e4c382984bac874f63b83e0db91d875566a550) Thanks [@indutny-signal](https://github.com/indutny-signal)! - chore(nsis): fix i18n of appCannotBeClosed

* [#6309](https://github.com/electron-userland/electron-builder/pull/6309) [`e29a6b8b`](https://github.com/electron-userland/electron-builder/commit/e29a6b8b36695a2ed9d2f9a57e4c1c74587d1b16) Thanks [@GCKPaulYang](https://github.com/GCKPaulYang)! - fix: update assistedMessages.yml

- [#6293](https://github.com/electron-userland/electron-builder/pull/6293) [`8ebfc962`](https://github.com/electron-userland/electron-builder/commit/8ebfc96276bffe0bc1ad394c5ae6843976e01709) Thanks [@sr258](https://github.com/sr258)! - Introduced env var to allow custom username for Bitbucket publish. This allows you to user a username different from the owner. No changes to interfaces or signatures that require changes in consumers.

## 22.14.3

### Patch Changes

- [#6247](https://github.com/electron-userland/electron-builder/pull/6247) [`a9ec90d5`](https://github.com/electron-userland/electron-builder/commit/a9ec90d539fdbb5786692629275b1a89bfd7aec4) Thanks [@erikrz](https://github.com/erikrz)! - fix (msi): broken shortcut icon for desktop and startup entry (#5965)

* [#6277](https://github.com/electron-userland/electron-builder/pull/6277) [`b83d4ea7`](https://github.com/electron-userland/electron-builder/commit/b83d4ea778893f692c0405670a774d645602f063) Thanks [@indutny-signal](https://github.com/indutny-signal)! - chore(nsis): internationalize appCannotBeClosed

## 22.14.2

### Patch Changes

- [#6248](https://github.com/electron-userland/electron-builder/pull/6248) [`f3590355`](https://github.com/electron-userland/electron-builder/commit/f3590355c61dab05a6c92c5951aae8e59503d693) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: dmg-license as an optional dependency while still enabling docs site to build properly

## 22.14.1

### Patch Changes

- [#6244](https://github.com/electron-userland/electron-builder/pull/6244) [`8ccb2da5`](https://github.com/electron-userland/electron-builder/commit/8ccb2da5d4c641b971f6a7403d3b2e3a3b844a05) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: dmg-license optional dependency

## 22.14.0

### Minor Changes

- [#6228](https://github.com/electron-userland/electron-builder/pull/6228) [`a9453216`](https://github.com/electron-userland/electron-builder/commit/a94532164709a545c0f6551fdc336dbc5377bda8) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: adding Bitbucket publisher and autoupdater

### Patch Changes

- Updated dependencies [[`a9453216`](https://github.com/electron-userland/electron-builder/commit/a94532164709a545c0f6551fdc336dbc5377bda8)]:
  - builder-util-runtime@8.9.0
  - builder-util@22.14.0
  - electron-publish@22.14.0

## 22.13.1

### Patch Changes

- [#6185](https://github.com/electron-userland/electron-builder/pull/6185) [`f6a30535`](https://github.com/electron-userland/electron-builder/commit/f6a3053563bd50dc77010d2910086c81acdf613e) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: Support Windows 11 in VMs

* [#6193](https://github.com/electron-userland/electron-builder/pull/6193) [`7f933d00`](https://github.com/electron-userland/electron-builder/commit/7f933d0004a0a5f808a2a1c71dca7362cab2728e) Thanks [@mmaietta](https://github.com/mmaietta)! - fix: adding snapStore to AllPublishOptions so that it properly is generated via `pnpm generate-schema`

* Updated dependencies [[`7f933d00`](https://github.com/electron-userland/electron-builder/commit/7f933d0004a0a5f808a2a1c71dca7362cab2728e)]:
  - builder-util-runtime@8.8.1
  - builder-util@22.13.1
  - electron-publish@22.13.1

## 22.13.0

### Minor Changes

- [#6176](https://github.com/electron-userland/electron-builder/pull/6176) [`6f42f646`](https://github.com/electron-userland/electron-builder/commit/6f42f646c9d36405c9d69ca45dda51baabdec4bd) Thanks [@gaodeng](https://github.com/gaodeng)! - feat: add `beforePack` hook to build process with the same payload interface as that of `afterPack`

* [#6167](https://github.com/electron-userland/electron-builder/pull/6167) [`f45110cb`](https://github.com/electron-userland/electron-builder/commit/f45110cbf66572d5748d21fc24dc26cabd06f35f) Thanks [@mmaietta](https://github.com/mmaietta)! - feat: Adding Keygen as an official publisher/updater for electron-builder (#6167)

### Patch Changes

- Updated dependencies [[`f45110cb`](https://github.com/electron-userland/electron-builder/commit/f45110cbf66572d5748d21fc24dc26cabd06f35f)]:
  - builder-util@22.13.0
  - builder-util-runtime@8.8.0
  - electron-publish@22.13.0

## 22.12.1

### Patch Changes

- c02ccbb9: fix: replace deprecated `--cache-min` option and use `--prefer-offline`
- Updated dependencies [6c945bd5]
  - builder-util@22.12.1
  - electron-publish@22.12.1

## 22.12.0

### Minor Changes

- 14974114: feat(nsis portable): Adding support for unique dir on each portable app launch
- a99a7c87: feat: allowing custom makensis url to be specified and adding flag to enable debug logging for NSIS scripts

## 22.11.11

### Patch Changes

- a4eae34f: Synchronizing CLI and package.json versions. Updating auto-publish values + changeset generation to be more frictionless
- 4a177dc0: fix(mac): Adding Developer ID Application entry for development signing when building not a mas target. Fixes: #6094
  fix(mac): Removing 3rd Party Mac Developer Application certificate selector. Fixes: #6101
- Updated dependencies [a4eae34f]
  - builder-util@22.11.11
  - builder-util-runtime@8.7.10
  - electron-publish@22.11.11

## 22.11.10

### Patch Changes

- 72ffc250: fix: App file walker including all node modules when a `node_modules/___` glob pattern is specified in `files` config (#6045)
- 878671d0: Updating patch number as many deps were updated as parted of RenovateBot integration
- Updated dependencies [878671d0]
  - builder-util-runtime@8.7.9
  - builder-util@22.11.10
  - electron-publish@22.11.10

## 22.11.9

### Patch Changes

- 1272afc5: Initial introduction of changset config
- Updated dependencies [1272afc5]
  - builder-util@22.11.9
  - builder-util-runtime@8.7.8
  - electron-publish@22.11.9
