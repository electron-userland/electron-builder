---
title: "Environment Variables"
---

# Environment Variables

electron-builder reads a handful of environment variables — almost all of them **secrets** (signing certificates, publish tokens) or **CI-provided** values (the release tag, repository slug). Everything else is configured through your [configuration file](./configuration.md), not the environment.

This page is a grouped reference for every environment variable electron-builder itself reads. For the deeper "how", each group links to the relevant guide.

:::warning[Upgrading from v26?]
Several environment variables were **removed in v27** — most notably `CI_BUILD_TAG` (use `CI_COMMIT_TAG`), `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY`, and the toolset-override variables (`USE_SYSTEM_WINE`, `ELECTRON_BUILDER_NSIS_DIR`, …). See [Removed in v27](#removed-in-v27) below and the [v27 breaking changes](./migration/v27-breaking-changes.md).
:::

---

## Code signing

Signing credentials are read from the environment so certificates and passwords never have to live in your config. **Never commit them to source control** — inject them via CI secrets. Each value accepts an HTTPS URL, a `file://` path, a local path, or a base64-encoded certificate string — standard base64 without surrounding quotes (line breaks in it are ignored; see [Base64 certificate values](./features/code-signing/code-signing.md#base64-certificate-values)).

### Shared / macOS

| Variable | Description |
|---|---|
| `CSC_LINK` | The certificate (`.p12`/`.pfx`) — HTTPS URL, `file://` path, local path, or base64 string. |
| `CSC_KEY_PASSWORD` | Password that decrypts the certificate at `CSC_LINK`. |

### macOS installer (PKG)

| Variable | Description |
|---|---|
| `CSC_INSTALLER_LINK` | Certificate for signing PKG installers (a Developer ID **Installer** certificate). |
| `CSC_INSTALLER_KEY_PASSWORD` | Password for the installer certificate. |

### Windows

| Variable | Description |
|---|---|
| `WIN_CSC_LINK` | Windows certificate. Falls back to `CSC_LINK` if unset. |
| `WIN_CSC_KEY_PASSWORD` | Password for the Windows certificate. Falls back to `CSC_KEY_PASSWORD` if unset. |
| `ELECTRON_BUILDER_OFFLINE` | `true` or `1`: Windows files are signed without a timestamp server (signtool, osslsigncode, HSM and PKCS#11), so signing works without network access; an empty value keeps timestamping on. A signature without a timestamp stops validating once the signing certificate expires, so the build warns once when it signs without one. See [the breaking-change note](./migration/v27-build-changes.md#electron_builder_offline-skips-the-signing-timestamp). |

:::tip[Cross-compiling Windows on macOS]
Use `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` to supply a separate Windows certificate while keeping your macOS certificate in `CSC_LINK` / `CSC_KEY_PASSWORD`.
:::

:::note[More signing variables]
The macOS keychain/identity variables (`CSC_NAME`, `CSC_KEYCHAIN`, used with the [identity sources](./features/code-signing/code-signing-mac.md#identity-sources) `mac.sign.allowedCredentials` lists) and Azure Trusted Signing variables (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`) are documented in the code-signing guides: [Code Signing](./features/code-signing/code-signing.md), [macOS](./features/code-signing/code-signing-mac.md), and [Windows](./features/code-signing/code-signing-win.md). In v27, `WIN_CSC_LINK` fallback applies only to `signtool` mode; `hsm`, `pkcs11`, and `azure` are configured through [`win.sign`](./migration/v27-config-changes.md#windows-signing-winsign).
:::

## Notarization (macOS)

For notarizing macOS apps distributed outside the Mac App Store. Provide **one** of the three credential sets. Full setup is in the [Notarization guide](./features/code-signing/notarization.md).

| Variable | Description |
|---|---|
| `APPLE_ID` | Apple ID email (Apple-ID auth). |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for that Apple ID. |
| `APPLE_TEAM_ID` | Apple Developer Team ID. |
| `APPLE_API_KEY` | Path to the App Store Connect API key (`.p8`), or the file's contents base64-encoded on one line so CI systems can mask it (`base64 < AuthKey_KEYID.p8 \| tr -d '\n'`). |
| `APPLE_API_KEY_ID` | Key ID for the App Store Connect API key. |
| `APPLE_API_ISSUER` | Issuer ID for the App Store Connect API key. |
| `APPLE_KEYCHAIN` | Keychain to search for a stored notarization profile. |
| `APPLE_KEYCHAIN_PROFILE` | Name of a `notarytool` keychain profile to use. |

## Update-manifest signing

The Ed25519 private key that signs `latest*.yml`, required on publishing builds unless `updateManifest: false`. `updateManifest.signingKey` / `signingKeyFile` in the configuration take precedence, and `updateManifest: false` ignores both variables. Full setup is in [Signed Update Manifests](./features/signed-update-manifests.md#ci-secrets).

| Variable | Description |
|---|---|
| `ELECTRON_BUILDER_UPDATE_SIGN_KEY` | The private key PEM file from `electron-builder create-update-key`, **base64-encoded** on one line so CI systems can mask it (`base64 < update-private-key.pem \| tr -d '\n'`). For several keys (rotation), concatenate the PEM files and encode them once. A raw PEM, or anything that is not the base64 of complete PEM keys, fails the build. |
| `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` | Path to the private key PEM file, used when `ELECTRON_BUILDER_UPDATE_SIGN_KEY` is unset. Several paths are joined with the OS path delimiter (`:` on Linux/macOS, `;` on Windows); relative paths resolve against the current working directory. |

---

## Publishing

Publish providers read their credentials from the environment. Publishing is **never** automatic — you must pass `--publish` explicitly (see [Publish](./publish.md)).

These publish credentials and the update-manifest signing key are not passed to the Windows signing tools (signtool, osslsigncode) or to makensis, including the `!finalize` / `!uninstfinalize` commands makensis runs: `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_RELEASE_TOKEN`, `GITLAB_TOKEN`, `BITBUCKET_TOKEN`, `BT_TOKEN`, `KEYGEN_TOKEN`, `CF_R2_ACCESS_KEY_ID`, `CF_R2_SECRET_ACCESS_KEY`, `DO_KEY_ID`, `DO_SECRET_KEY`, `SNAP_CSC_LINK`, `SNAPCRAFT_STORE_CREDENTIALS`, `SNAPCRAFT_STORE_AUTH` and `ELECTRON_BUILDER_UPDATE_SIGN_KEY`. Names match case-insensitively. All other variables are passed, including `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` (a path, not the key), the code-signing variables (`CSC_*`, `WIN_CSC_*`) and the variables a signing provider reads to authenticate. This includes the S3 variables `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, because an AWS KMS signing module reads the same names, and `AZURE_*` for a cloud key store. The environment of the other programs electron-builder starts is described under [Programs electron-builder starts](#programs-electron-builder-starts).

### GitHub

| Variable | Description |
|---|---|
| `GH_TOKEN` / `GITHUB_TOKEN` | GitHub token. If either is defined, publishing defaults to `[{ provider: "github" }]`. When `github.host` is set, publishing sends the token to that host. Also used for `squirrelWindows.remoteReleases` on github.com when [`squirrelWindows.remoteToken`](./squirrel-windows.md#remotetoken) is not set. |
| `GITHUB_RELEASE_TOKEN` | If defined, used **instead of** `GH_TOKEN`/`GITHUB_TOKEN` to publish the release (so you can keep a read-only token for update checks and a read-write token for releasing). When `github.host` is set, publishing sends it to that host. |

### GitLab

| Variable | Description |
|---|---|
| `GITLAB_TOKEN` | GitLab token. Required to publish to the `gitlab` provider. If defined (and no GitHub token is), publishing defaults to `[{ provider: "gitlab" }]`. When `gitlab.host` is set, publishing sends the token to that host. |

### Bitbucket

| Variable | Description |
|---|---|
| `BITBUCKET_TOKEN` | Bitbucket token. Required to publish to the `bitbucket` provider. If defined (and no GitHub, GitLab or Keygen token is), publishing defaults to `[{ provider: "bitbucket" }]`. |
| `BITBUCKET_USERNAME` | Bitbucket username / Atlassian account email — selects the auth scheme (see below). |

:::warning[v27 auth change]
In v27 the Bitbucket publisher selects its auth scheme by whether a username is present:

- **`BITBUCKET_USERNAME` set** → HTTP **Basic** auth. Use this for an **app password** or an Atlassian **API token**.
- **No username** → the token is sent as `Authorization: Bearer <token>` (a repository / project / workspace **access token**).

If `BITBUCKET_TOKEN` holds an app password or API token, you **must** also set `BITBUCKET_USERNAME`. See [the breaking-change note](./migration/v27-build-changes.md#bitbucket-cloud-publishing-token-without-username-uses-bearer-auth).
:::

### Keygen

| Variable | Description |
|---|---|
| `KEYGEN_TOKEN` | Keygen token. If defined (and neither a GitHub nor a GitLab token is), publishing defaults to `[{ provider: "keygen" }]`. When `keygen.host` is set, publishing sends the token to that host. |

### Cloudflare R2

| Variable | Description |
|---|---|
| `CF_R2_ACCESS_KEY_ID` | R2 access key ID (an R2 API token with Object Read & Write). |
| `CF_R2_SECRET_ACCESS_KEY` | R2 secret access key. |

### Amazon S3

Read only when the S3 publish configuration sets `awsCredentials: { source: "env" }` (there is no default source). You can change the variable names with `awsCredentials.env`.

| Variable | Description |
|---|---|
| `AWS_ACCESS_KEY_ID` | AWS access key ID. |
| `AWS_SECRET_ACCESS_KEY` | AWS secret access key. |
| `AWS_SESSION_TOKEN` | Optional session token for temporary credentials. |

Since v27, `AWS_PROFILE`, `AWS_SDK_LOAD_CONFIG`, `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` are **not** read, and publishing without `awsCredentials.source` fails. To use a named profile from the shared config/credentials files (including IAM Identity Center / SSO), set `awsCredentials: { source: "profile", profile: "<name>" }` in the [S3 publish options](./publish.md#s3); for a role assumed from an SSO profile via `source_profile`, set `{ source: "sso-role-chain", profile: "<name>" }`. The SSO and STS calls made for either source do not read `AWS_REGION`, `AWS_DEFAULT_REGION` or `AWS_ENDPOINT_URL*`.

### DigitalOcean Spaces

| Variable | Description |
|---|---|
| `DO_KEY_ID` | Spaces access key ID. |
| `DO_SECRET_KEY` | Spaces secret access key. |

### Snap Store

| Variable | Description |
|---|---|
| `SNAP_CSC_LINK` | Base64-encoded Snap Store credentials or a file path (the CI-friendly equivalent of `snapcraft.cscLink`). Used for Snap Store publishing and Launchpad remote builds when `snapcraft.allowedCredentials` lists `SNAP_CSC_LINK`. |
| `SNAPCRAFT_STORE_CREDENTIALS` | Plain-text macaroon, passed to `snapcraft` as is when `snapcraft.allowedCredentials` lists `SNAPCRAFT_STORE_CREDENTIALS` and neither a listed `snapcraft.cscLink` nor a listed `SNAP_CSC_LINK` is set. |

Snap Store publishing and Launchpad remote builds use only the credential sources `snapcraft.allowedCredentials` lists (`cscLink`, `SNAP_CSC_LINK`, `SNAPCRAFT_STORE_CREDENTIALS`, `snapcraftLogin` for the `snapcraft login` session), and fail with an `InvalidConfigurationError` without that list, or when one of these variables is set but not listed. See [Snap → Authentication](./snap.md#authentication).

---

## Programs electron-builder starts {#programs-electron-builder-starts}

The programs electron-builder starts itself get the build's environment without the variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASS`, `CREDENTIAL`, `CSC` or `AUTH` (ignoring case), on every platform, with these exceptions:

- signtool, osslsigncode and makensis get every variable except the publish credentials listed under [Publishing](#publishing).
- Azure Trusted Signing also gets the `AZURE_*` variables.
- `snapcraft` gets the Snap Store credentials of the first listed source of `snapcraft.allowedCredentials` that is set (`snapcraft.cscLink`, `SNAP_CSC_LINK`, `SNAPCRAFT_STORE_CREDENTIALS`) as `SNAPCRAFT_STORE_CREDENTIALS`, and none with the `snapcraft login` session. `snapcraft upload` also gets `SNAPCRAFT_STORE_AUTH` from the environment.
- A Yarn Berry dependency install also gets the variables that `npmAuthToken` / `npmAuthIdent` in `.yarnrc.yml` reference.
- `dmgbuild`, and `flatpak-builder` for a manifest with `modules`, get the whole environment.

The libraries electron-builder calls (`@electron/osx-sign` for `codesign`, `@electron/notarize` for `notarytool`, `@electron/rebuild`, `@electron/universal`) start their programs with the whole environment. Hooks run in electron-builder's own process and see the whole environment.

---

## CI and release tags

electron-builder detects the release tag and repository from standard CI variables. These are normally **set by your CI provider**, not by you — the exception is `CI_COMMIT_TAG`, which you can set manually (e.g. on GitLab or self-hosted CI) to provide the tag.

| Variable | Description |
|---|---|
| `CI_COMMIT_TAG` | The release tag (GitLab's standard variable). Set this manually where no other tag variable is present. |
| `TRAVIS_TAG` | Tag on Travis CI. |
| `APPVEYOR_REPO_TAG_NAME` | Tag on AppVeyor. |
| `CIRCLE_TAG` | Tag on CircleCI. |
| `BITRISE_GIT_TAG` | Tag on Bitrise. |
| `BITBUCKET_TAG` | Tag on Bitbucket Pipelines. |
| `GITHUB_REF_TYPE` / `GITHUB_REF_NAME` | On GitHub Actions, the tag is taken from `GITHUB_REF_NAME` when `GITHUB_REF_TYPE` is `tag`. |

The GitHub repository is auto-detected from `TRAVIS_REPO_SLUG`, `APPVEYOR_REPO_NAME`, or `CIRCLE_PROJECT_USERNAME`/`CIRCLE_PROJECT_REPONAME` (falling back to your `package.json` `repository` field or `.git/config`).

:::warning[CI_BUILD_TAG removed in v27]
`CI_BUILD_TAG` was **removed** — use `CI_COMMIT_TAG` instead. See [the breaking-change note](./migration/v27-build-changes.md#ci_build_tag-environment-variable).
:::

### Pull-request builds {#pull-request-builds}

A build is a pull-request build when `GITHUB_BASE_REF`, `TRAVIS_PULL_REQUEST`, `CIRCLE_PULL_REQUEST`, `BITRISE_PULL_REQUEST` or `APPVEYOR_PULL_REQUEST_NUMBER` is set to a non-empty value other than `false`. electron-builder does not publish it, and does not sign or notarize its macOS app, unless:

| Variable | Description |
|---|---|
| `PUBLISH_FOR_PULL_REQUEST` | `true` publishes a pull-request build; the build then gets your publish credentials. |
| `CSC_FOR_PULL_REQUEST` | `true` signs and notarizes the macOS app of a pull-request build; the build then gets your signing credentials. Any other value, an empty one included, leaves it unsigned. Windows signing does not depend on it. See [the breaking-change note](./migration/v27-build-changes.md#csc-for-pull-request-true). |

Set them only if untrusted forks cannot open pull requests against the repository.

---

## Cache & download

| Variable | Description |
|---|---|
| `ELECTRON_BUILDER_CACHE` | Overrides electron-builder's cache directory, which holds the toolsets and the Electron artifacts electron-builder extracts, such as ffmpeg. Must be an **absolute** path. Defaults to `~/Library/Caches/electron-builder` (macOS), `%LOCALAPPDATA%\electron-builder\Cache` (Windows), or `$XDG_CACHE_HOME/electron-builder` / `~/.cache/electron-builder` (Linux). `@electron/get` caches the Electron zip in its own cache root, which this variable does not change: see [Offline / Air-Gapped Builds](./tutorials/offline-air-gapped-builds.md#cache-layout). |
| `ELECTRON_DOWNLOAD_CACHE_MODE` | The cache mode electron-builder passes to `@electron/get` for the downloads it makes through it, such as the Electron zip: `0` ReadWrite (the default), `1` ReadOnly, `2` WriteOnly (downloads again and replaces the cached copy), `3` Bypass; other values are ignored. See [`ElectronGetOptions.force` removed](./migration/v27-config-changes.md#electrongetoptionsforce-removed). |
| `ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP` | `true` allows a plain-`http` mirror or download URL on a host other than `localhost`, `127.0.0.1` or `[::1]`; any other value does not. See [the breaking-change note](./migration/v27-build-changes.md#electron_builder_binaries_allow_http-renamed). |
| `USE_HARD_LINKS` | Set to `"true"` to copy files via hard links where possible (faster, less disk use). Ignored on Windows. |

:::note[Electron mirror]
To download Electron from a mirror, configure [`electronGet.mirrorOptions`](./migration/v27-config-changes.md#electrondownload-electronget) in your build config — e.g. `electronGet: { mirrorOptions: { mirror: "https://my-mirror/" } }`. (In v26 this was `electronDownload.mirror`.) `@electron/get`, which downloads Electron, also reads the `ELECTRON_MIRROR`, `ELECTRON_CUSTOM_DIR` and `ELECTRON_CUSTOM_FILENAME` environment variables: `ELECTRON_MIRROR` takes precedence over `mirrorOptions.mirror`, and the other two set the directory and the file name on a mirror whose layout differs from the default. See [Configuration](./configuration.md).
:::

---

## Debugging

| Variable | Description |
|---|---|
| `DEBUG=electron-builder` | Enables verbose debug logging via the [`debug`](https://www.npmjs.com/package/debug) package. |
| `FPM_DEBUG` | `true`, `1` or an empty value: runs fpm with `--debug` for deb, rpm and the other fpm targets. |
| `ELECTRON_BUILDER_REMOVE_STAGE_EVEN_IF_DEBUG` | `true`, `1` or an empty value: removes a target's staging directory also while `DEBUG=electron-builder` logging is on, which keeps it otherwise. |
| `NPM_NO_BIN_LINKS` | `true`, `1` or an empty value: passes `--no-bin-links` to a dependency install that electron-builder runs with Yarn Berry. |

```bash
DEBUG=electron-builder electron-builder --linux snap
```

Namespaced channels are also available — e.g. `DEBUG=electron-builder:7z` for archive operations, or `DEBUG=electron-builder*` for everything.

The flatpak target has no namespace of its own: `DEBUG=electron-builder` logs every command the target runs, and a failed command prints its output without any `DEBUG` setting. `DEBUG=@malept/flatpak-bundler` has no effect (see the [v27 migration notes](./migration/v27-build-changes.md#flatpak-tooling-requirements)).

---

## Installed app

| Variable | Description |
|---|---|
| `ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER` | Read by electron-updater in the running app, for testing only: the [package manager that installs a deb or rpm update](./features/auto-update.md#linux-package-manager). |

---

## Removed in v27

These variables were removed in v27. `electron-builder migrate-schema` does **not** rewrite them — update your scripts and config manually.

| Removed variable | Replacement |
|---|---|
| `CI_BUILD_TAG` | [`CI_COMMIT_TAG`](#ci-and-release-tags) |
| `ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY` | The [`ignoredProductionDependencies`](./configuration.md) build option — see the [breaking-change note](./migration/v27-build-changes.md#redundant-production-dependencies-are-excluded-not-rejected). |
| `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP` | [`ELECTRON_BUILDER_DANGEROUSLY_ALLOW_HTTP`](./environment-variables.md#cache--download) — see the [breaking-change note](./migration/v27-build-changes.md#electron_builder_binaries_allow_http-renamed). |

### Toolset overrides

The environment variables that pointed electron-builder at custom build-tool bundles are removed (`CUSTOM_DMGBUILD_PATH`, which selects the dmgbuild binary, is kept). Supply a custom bundle through a [`ToolsetCustom`](./migration/v27-build-changes.md#toolset-env-var-overrides-removed) object on the relevant `toolsets` key (`toolsets.<name>: { url, checksum }`).

| Removed variable | What it controlled |
|---|---|
| `USE_SYSTEM_WINE` | Forced host-installed Wine instead of the bundle. Replaced by `toolsets.wine: "system"`. |
| `USE_SYSTEM_SIGNCODE` | Forced host `signtool`/`signcode`. |
| `USE_SYSTEM_OSSLSIGNCODE` | Forced host `osslsigncode`. |
| `USE_SYSTEM_FPM` | Forced host-installed `fpm`. |
| `APPIMAGE_TOOLS_PATH` | AppImage build tools (`mksquashfs`, runtime). |
| `LINUX_TOOLS_MAC_PATH` | Linux-tools-mac bundle (`ar`, `lzip`, `gtar`). Replaced by `toolsets.archive`. |
| `CUSTOM_FPM_PATH` | FPM executable. |
| `ELECTRON_BUILDER_NSIS_DIR` | NSIS compiler bundle directory. |
| `ELECTRON_BUILDER_NSIS_RESOURCES_DIR` | NSIS resources/plugins directory. |
| `CUSTOM_NSIS_RESOURCES` | Alternate NSIS resources bundle. |
| `ELECTRON_BUILDER_WINE_TOOLSET_DIR` | Wine bundle directory. |
| `MKSQUASHFS_PATH` | `mksquashfs` for legacy-base snaps. Replaced by `toolsets.appimage`. |
| `ELECTRON_BUILDER_7ZIP_PATH` | 7-Zip executable. Replaced by `toolsets.sevenZip`. |
| `ELECTRON_BUILDER_ICONS_TOOLSET_DIR` | Icons toolset bundle directory. Replaced by `toolsets.icons`. |
| `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH` | `osslsigncode` executable. Replaced by `toolsets.winCodeSign`. |
| `ELECTRON_BUILDER_RCEDIT_PATH` | `rcedit` executable. Replaced by `toolsets.winCodeSign`. |
| `ELECTRON_BUILDER_WINDOWS_KITS_PATH` | Windows Kits directory. Replaced by `toolsets.winCodeSign`. |
| `SIGNTOOL_PATH` | Path to `signtool.exe`. Replaced by `win.sign` and `toolsets.winCodeSign`. |

A build with one of the removed variables above set to a non-empty value fails, except `MKSQUASHFS_PATH`, `CUSTOM_NSIS_RESOURCES`, `ELECTRON_BUILDER_OSSL_SIGNCODE_PATH`, `ELECTRON_BUILDER_RCEDIT_PATH`, `ELECTRON_BUILDER_WINDOWS_KITS_PATH` and `ELECTRON_BUILDER_BINARIES_ALLOW_HTTP`, which have no effect and warn. Set to an empty value, any of them has no effect and warns.

The two signing `USE_SYSTEM_*` variables (`USE_SYSTEM_SIGNCODE`, `USE_SYSTEM_OSSLSIGNCODE`) have **no env-var replacement** — configure signing through [`win.sign`](./migration/v27-config-changes.md#windows-signing-winsign) and the `winCodeSign` toolset. For the full replacement mechanics (archive formats, checksums, `file://` directories), see [Toolset env-var overrides removed](./migration/v27-build-changes.md#toolset-env-var-overrides-removed).

