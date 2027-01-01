---
title: CLI
---

<!-- HELP_OUTPUT_START -->
```
electron-builder

Build

Commands:
  electron-builder build                           Build                         [default]
  electron-builder install-app-deps                Install app deps
  electron-builder node-gyp-rebuild                Rebuild own native code
  electron-builder publish                         Publish a list of artifacts
  electron-builder create-self-signed-cert         Create self-signed code signing cert fo
                                         r Windows apps
  electron-builder start                           Run application in a development mode u
                                         sing electron-webpack
  electron-builder clear-cache                     Clear the electron-builder default cach
                                         e directory
  electron-builder create-update-key               Generate an Ed25519 keypair for signing
                                          auto-update manifests
  electron-builder sign-update-manifest <files..>  Re-sign edited auto-update manifests (l
                                         atest*.yml) in place, or verify them
  electron-builder migrate-schema                  Migrate build config from v26 to v27 fo
                                         rmat
  electron-builder verify [dir]                    Verify code signatures, notarization an
                                         d update-manifest signatures of built a
                                         rtifacts

Building:
  -m, -o, --mac, --macos       Build for macOS, accepts target list (see https:/
                               /www.electron.build/mac).                 [array]
  -l, --linux                  Build for Linux, accepts target list (see https:/
                               /www.electron.build/linux)                [array]
  -w, --win, --windows         Build for Windows, accepts target list (see https
                               ://www.electron.build/win)                [array]
      --x64                    Build for x64                           [boolean]
      --ia32                   Build for ia32                          [boolean]
      --armv7l                 Build for armv7l                        [boolean]
      --arm64                  Build for arm64                         [boolean]
      --universal              Build for universal                     [boolean]
      --dir                    Build unpacked dir. Useful to test.     [boolean]
      --prepackaged, --pd      The path to prepackaged app (to pack in a distrib
                               utable format)
      --projectDir, --project  The path to project directory. Defaults to curren
                               t working directory.
  -c, --config                 The path to an electron-builder config. Defaults
                               to `electron-builder.yml` (or `json`, or `json5`,
                                or `js`, or `ts`), see https://www.electron.buil
                               d/configuration

Publishing:
  -p, --publish  Publish artifacts, see https://www.electron.build/publish
                [choices: "onTag", "onTagOrDraft", "always", "never", undefined]

Other:
      --help     Show help                                             [boolean]
      --version  Show version number                                   [boolean]

Examples:
  electron-builder -mwl                     build for macOS, Windows and Linux
  electron-builder --linux deb tar.xz       build deb and tar.xz for Linux
  electron-builder --win --arm64            build for Windows arm64
  electron-builder -c.extraMetadata.foo=ba  set package.json property `foo` to `
  r                                         bar`
  electron-builder --config.nsis.unicode=f  configure unicode options for NSIS
  alse

See https://electron.build for more documentation.
```
<!-- HELP_OUTPUT_END -->

For other commands please see help using `--help` arg, e.g. `./node_modules/.bin/electron-builder install-app-deps --help`

:::tip
[npx](https://docs.npmjs.com/cli/v10/commands/npx) is bundled with Node.js, so you can simply use `npx electron-builder`.
:::

:::note[Requirements]
electron-builder v27 requires **Node.js >=22.12.0**. Upgrading from v26? Review the [v27 breaking changes](./migration/v27-breaking-changes.md), then follow the [migration walkthrough](./migration/v26-to-v27.md).
:::

## `sign-update-manifest`

Re-signs one or more existing `latest*.yml` files in place with the [update signing key](./features/signed-update-manifests.md), so a published manifest can be edited — for example to change `stagingPercentage` — without rebuilding. Like `publish`, it reads the project configuration from the current directory; the keys come from its `updateManifest` settings or the `ELECTRON_BUILDER_UPDATE_SIGN_KEY(_FILE)` environment variables, as in a build.

```bash
electron-builder sign-update-manifest latest.yml latest-mac.yml                       # keys from the config or the environment
electron-builder sign-update-manifest latest.yml -c electron-builder.release.yml      # a different config file
electron-builder sign-update-manifest latest.yml -c.updateManifest.signingKeyFile=k.pem # override one setting
electron-builder sign-update-manifest latest.yml --verify                             # check against updateManifest.publicKey; nothing is written
electron-builder sign-update-manifest dist/latest-linux.yml --rehash                  # take sha512 and size from the listed files, then sign
```

A listed file whose `sha512` or `size` does not match its entry makes the command fail (files are looked for next to the manifest and in the build output folder, as `verify` looks for them); `--rehash` takes both from the file, for an artifact a release step changed after the build. See [Re-signing after a file changed](./features/signed-update-manifests.md#re-signing-after-a-file-changed).

`--verify` runs the manifest check of [`verify`](#verify) on the given files only, against `updateManifest.publicKey`, and never loads a signing key; use `verify` for the whole build output. A manifest that uses YAML aliases fails `--verify`, as it fails `verify`; signing writes it without them (every alias expanded) and warns.

See [Re-signing a published manifest](./features/signed-update-manifests.md#re-signing-a-published-manifest).

## `migrate-schema`

New in v27. Rewrites your build configuration from the v26 shape to the v27 shape **in place**, applying every config-level breaking change (see the [walkthrough](./migration/v26-to-v27.md#step-1-run-the-automated-migrator)).

```bash
electron-builder migrate-schema            # apply changes in place
electron-builder migrate-schema --dry-run  # preview without writing (alias: -n)
```

- Auto-detects your config: the `package.json` `build` key, or `electron-builder.{yml,yaml,json,json5,toml,js,cjs,mjs,ts}`. Pass `--config <path>` for a non-default file and `--project-dir <dir>` for the project root. For a build script that passes its configuration to `build({ config })`, pass the script: `electron-builder migrate-schema --config scripts/build.mjs`. It rewrites only that one file. If it `extends` another config file of your project, `migrate-schema` names that file when it has v26 options to rewrite: run `electron-builder migrate-schema --config <that file>` for it as well.
- Rewrites **static** configs (`json`/`json5`/`yaml`/`package.json`) and **programmatic** ones (`.js`/`.ts`/`.cjs`/`.mjs`: the exported config object and the `config` of each `build()` call, via an AST codemod that preserves comments and formatting and needs the TypeScript 5 or 6 compiler API, from `typescript` 5.x/6.x or from `@typescript/typescript6` next to TypeScript 7, installed in the project or where electron-builder is installed).
- **TOML** is detected but not rewritten (the `toml` library is read-only) — it prints the required changes for you to apply. **JSON5**, and a `.json` config with comments or other JSON5 syntax, is re-serialized as JSON (comments are not preserved).
- Prints a **warning** for anything it cannot rewrite mechanically (e.g. `squirrelWindows.customSquirrelVendorDir`, or a section or option of a JS/TS config it cannot read: a value from a function call, a condition or an import, a later assignment such as `config.mac = …`, or a later use of an option it moved, such as `config.files.push(…)`) and an **advisory** for runtime defaults and behavior changes worth checking (an `nsis-web` target, a per-machine `nsis` / `nsisWeb` installer, a custom `win.sign.sign` hook without a publisher name, a `win.sign.publisherName` entry that is not a distinguished name, `win.sign: false` / `null` or `win.sign.publisherName: null` without `win.verifyUpdateCodeSignature: false`, a `generic` publish `url` with a query string, a publish feed over plain `http` to a host that is not loopback ([update requests require https](./migration/v27-runtime-changes.md#update-requests-require-https)), a GitHub `tagNamePrefix: ""`, macOS configs relying on the default entitlements, a `fileOptions.files` pattern that names `.pdb` files, `toolsets.linuxToolsMac` (a key of the v27 prereleases, which it removes), `forceCodeSigning`, `mac.notarize: true`). Advisories never change the file. See [what it does and does not do](./migration/v27-breaking-changes.md#new-command-migrate-schema).

:::note[Removed CLI flags]
The v22-era `--em.build` / `--em.directories` flags were removed — pass build config inline with `-c` (e.g. `-c.directories.output=dist`). A build publishes only with an explicit [`--publish`](./publish.md) policy.
:::

## `verify`

New in v27. Checks the signatures of a build's output and exits with code 1 when a check fails — a post-build gate for CI, the checks [`forceCodeSigning`](./features/code-signing/code-signing.md#the-forcecodesigning-option) makes during a build plus what can only be seen afterwards.

```bash
electron-builder verify                    # the output directory (directories.output) of the project configuration
electron-builder verify path/to/dist       # another directory, e.g. downloaded build artifacts
electron-builder verify --allow-unverified # only warn about checks that cannot run on this host
electron-builder verify --mdm              # also check what MDM tools rely on, see below
```

What it checks:

- **Update manifests** — every `latest*.yml` (found by its content, also a further provider's in a subdirectory, such as `nsis-web/<provider>/latest.yml`; symlinks in the output are not followed) must be signed by a key in the trust list (`updateManifestPublicKey`) that each packaged app of its platform embeds in `app-update.yml`, the check electron-updater makes; every entry of that trust list must be an Ed25519 public key, as electron-updater requires, and a trust list that electron-updater refuses fails the check, also for a cutover release. Without a packaged app in the directory, it uses `updateManifest.publicKey` instead, and without that the manifest cannot be verified. `verify` uses public keys only: it never loads a signing key, from the configuration or `ELECTRON_BUILDER_UPDATE_SIGN_KEY` / `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE`, so a cutover release signed outside its embedded trust list (`allowSigningKeyOutsideTrustList`) is reported as skipped. Every file a manifest lists, `nsis-web` packages included, must match an artifact by sha512 and size, which catches an artifact changed after the manifest was written; when a file of the listed name is there, the result says whether only its size is stale or the file itself changed. A manifest that uses YAML aliases, and a `.yml` that is not valid YAML, fail, as electron-updater rejects them. `electron-builder publish -f` shares these file checks, but only warns.
- **macOS** — every `.app` must have a valid code signature (`codesign --verify --deep --strict`) and, outside the Mac App Store, a stapled notarization ticket (`stapler validate`). A `.pkg` must be signed (`pkgutil --check-signature`) and notarized, and a DMG with `dmg.sign: true` must be signed. Any valid signature counts.
- **Windows** — installers, `.msi` / AppX / MSIX packages and the app executable must carry a valid Authenticode signature, and the update installers must match the `publisherName` electron-updater verifies them against.

The options of the project configuration are honored: `updateManifest: false`, `mac.notarize: false`, `mac.sign: null` (`mas.sign` / `masDev.sign` for Mac App Store apps), `win.sign: false` and `win.signExts` exclusions turn the checks they affect into warnings. Pass the configuration of the build with `-c` / `--config` and `--projectDir` as for a build.

`codesign`, `stapler`, `pkgutil` and Windows PowerShell are started by absolute path, from [`toolsets.executables`](./toolsets.md#executables) of the configuration or their default locations, never from `PATH`.

A check that cannot run on this host fails, unless `--allow-unverified` is passed: macOS checks need macOS, the signature hash of a Windows file can only be validated on Windows (elsewhere only its signer is read), and an update manifest needs a trust list to be verified against. Store-only AppX/MSIX packages are unsigned by design: exclude them with `win.signExts: ["!.appx"]`.

### MDM readiness: `--mdm`

```bash
electron-builder verify --mdm              # also check what MDM tools rely on
```

`--mdm` adds static checks of what an MDM relies on when it deploys the installers of the output (the `.pkg`, `.msi` and `.exe` files directly in the output directory, and the `.app` of the mac targets). It installs nothing:

| Check | What fails | Runs on |
| --- | --- | --- |
| `MDM signature timestamp` | an `.app` or `.pkg` without a Developer ID signature with a trusted timestamp (unsigned, ad-hoc signed, or signed without `--timestamp`; `codesign --display`, `pkgutil --check-signature`); an `.msi` or `.exe` installer that is unsigned, signed without a timestamp, or timestamped but with a signature Windows does not report `Valid` (`Get-AuthenticodeSignature`). A signature without a timestamp stops being valid when its certificate expires. | macOS for `.app` / `.pkg`, Windows for `.msi` / `.exe` |
| `MDM notarization` | an `.app` or `.pkg` without a stapled notarization ticket (`stapler validate`) | macOS |
| `MDM Info.plist` | an `.app` whose `CFBundleIdentifier` is not a bundle ID, or whose `CFBundleShortVersionString` or `CFBundleVersion` is not one to three dot-separated integers. electron-builder copies the `package.json` version, so a prerelease such as `1.2.0-beta.1` fails: set `mac.bundleShortVersion` and `mac.bundleVersion` (or `buildVersion`) for such builds. | any host |
| `MDM install scope` | a relocatable `.pkg`, pkgbuild's default, which Installer may install over a stray copy of the app anywhere on the Mac instead of the install location: set [`pkg.isRelocatable: false`](./pkg.md#installation-behavior-options). An `.msi` that installs per user, as the MSI target does by default (`ALLUSERS=2` with `MSIINSTALLPERUSER=1`): run as SYSTEM, as an MDM runs a device-context install, it installs into the profile of SYSTEM. Set [`msi.perMachine: true`](./msi.md#per-machine-vs-per-user-installation), or deploy it in user context. The scope of an `msiWrapped` MSI is skipped: the NSIS installer it runs decides where the app goes, so set `nsis.perMachine` instead. | any host for `.pkg` (read from its `PackageInfo`), Windows for `.msi` (read from its Property table) |
| `MDM upgrade code` | an `.msi` without a valid `UpgradeCode` in its Property table, so a new version installs next to the old one | Windows |

A check that needs a tool this host does not have is reported as skipped, so `verify --mdm` on Linux runs the `Info.plist` and pkg install scope checks and skips the rest; run it on macOS for the pkg and on Windows for the MSI to run them all. The MDM checks do not honor the opt-outs of the configuration (`mac.notarize: false`, `win.sign: false`): they report what the MDM gets. Without `--mdm`, `verify` checks what it checked before.

The defaults stay as they are: a default pkg (relocatable) and a default MSI (per user) fail `--mdm`, and so does a prerelease version.

To also install the installers the way an MDM does (as root and as SYSTEM) in GitHub Actions, call the [MDM test workflow](./features/mdm-test-workflow.md).

In CI, verify before you publish, for example on macOS:

```bash
electron-builder --mac --publish never
electron-builder verify
electron-builder publish -f dist/*.dmg dist/*.zip dist/*.blockmap dist/latest-mac.yml
```

`electron-builder publish -f` checks an update manifest before it uploads anything: it must be signed, and, when `updateManifest.publicKey` is set, signed by one of those keys. See [Signed update manifests are required](./migration/v27-build-changes.md#signed-update-manifests-are-required).

It exits with code 1 when publishing fails, for example when a publisher cannot be loaded or an upload fails, so the CI step fails too. See [`electron-builder publish` exits with code 1 when publishing fails](./migration/v27-build-changes.md#publish-command-exits-with-code-1).

When it uploads update info (`latest*.yml` or a channel's `.yml`) or a file that update info lists (an installer or package, a macOS zip, an `nsis-web` package or a `.blockmap`), it also warns, without failing the upload: once with the rules electron-updater applies to these files, then for each uploaded file whose `size` or `sha512` differs from what the uploaded update info declares for it (matched by file name), and for update info that uses YAML aliases. A file changed after the build, for example an installer signed again by a release script, needs update info regenerated with it and signed again; see [Full downloads stop at the declared size](./migration/v27-runtime-changes.md#full-downloads-stop-at-the-declared-size) and [Update manifests whose YAML aliases expand too far are rejected](./migration/v27-runtime-changes.md#update-manifest-yaml-aliases-are-limited).

Prepend `npx` to sample commands below if you run them from Terminal and not from `package.json` scripts.

:::note[build for macOS, Windows and Linux]
`electron-builder -mwl`
:::

:::note[build deb and tar.xz for Linux]
`electron-builder --linux deb tar.xz`
:::

:::note[build NSIS 32-bit installer for Windows (Electron <= 43 only)]
`electron-builder --windows nsis:ia32`

[Electron 44 removed Windows ia32 builds](https://github.com/electron/electron/pull/51816) — ia32 requires `electronVersion` <= 43.x (supported until the v43 series reaches end-of-life in January 2027).
:::

:::note[set package.json property foo to bar]
`electron-builder -c.extraMetadata.foo=bar`
:::

:::note[configure unicode options for NSIS]
`electron-builder -c.nsis.unicode=false`
:::

## Target

Without target configuration, electron-builder builds Electron app for current platform and current architecture using default target.

* macOS - DMG and ZIP for Squirrel.Mac.
* Windows - [NSIS](./nsis.md).
* Linux:
    - if you build on Windows or macOS: [Snap](./snap.md) and [AppImage](./appimage.md) for x64.
    - if you build on Linux: [Snap](./snap.md) and [AppImage](./appimage.md) for current architecture.

Platforms and archs can be configured using [CLI args](https://github.com/electron-userland/electron-builder#cli-usage), or in the configuration.

For example, if you don't want to pass `--x64` and `--arm64` flags each time, but instead build by default NSIS target for all archs for Windows (add `ia32` only when staying on Electron <= 43):

:::note[Configuration]

package.json
```json
"build": {
  "win": {
    "target": [
      {
        "target": "nsis",
        "arch": [
          "x64",
          "arm64"
        ]
      }
    ]
  },
  "mac": {
    "target": [
      {
        "target": "dmg",
        "arch": [
          "universal"
        ]
      }
    ]
  }
}
```

electron-builder.yml
```yaml
win:
  target:
    - target: nsis
      arch:
        - x64
        - arm64
mac:
  target:
    - target: dmg
      arch: universal
```

electron-builder.config.js (used with `--config electron-builder.config.js`)
```js
module.exports = {
  "win": {
    "target": [
      {
        "target": "nsis",
        "arch": [
          "x64",
          "arm64"
        ]
      }
    ]
  },
  "mac": {
    "target": [
      {
        "target": "dmg",
        "arch": [
          "universal"
        ]
      }
    ]
  }
}
```
:::

and use
```
build -wl
```

### TargetConfiguration
* **<code id="TargetConfiguration-target">target</code>** String - The target name. e.g. `snap`.
* <code id="TargetConfiguration-arch">arch</code> "x64" | "ia32" | "armv7l" | "arm64" | "universal" - The arch or list of archs.
