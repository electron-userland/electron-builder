---
title: "Signed Update Manifests"
---

# Signed Update Manifests

electron-updater always verifies the sha512 checksum of a downloaded artifact against the update manifest (`latest.yml` / `latest-mac.yml` / `latest-linux.yml`). Without a signature, the manifest itself is checked only by the transport (HTTPS): an install updates to the artifact and checksum that the manifest on your update server names.

With signed update manifests, electron-builder signs each `latest*.yml` with one or more **Ed25519** private keys at publish time, and electron-updater verifies the signature — before anything is downloaded — against a list of trusted public keys baked into the app at build time. Signing uses Node's built-in `crypto`; no additional dependencies or external tools are involved.

Signing is **required**: publishing a build that emits auto-update metadata fails unless a signing key resolves, and `updateManifest: false` is the only way to opt out. See [Opting out](#opting-out).

Verification depends on whether the app embeds a public key:

- Apps built **without** a public key ignore the `signature`/`signatures` fields in the manifest (a one-time warning notes that verification is disabled).
- Apps built **with** a public key **fail closed**: an unsigned or tampered manifest aborts the update check before any download starts.

:::warning[Full protection arrives one release after adoption]
Installs already in the field carry whatever `app-update.yml` they shipped with. Those built before you adopted signing have no trusted key, so they keep accepting unsigned manifests — signing a release does not retroactively protect the installs that will consume it. The installs protected by a signed manifest are the ones built *after* the public key was embedded.
:::

## Quick setup

**1. Generate a keypair** (once per app or release channel):

```sh
npx electron-builder create-update-key
```

This writes `update-private-key.pem` (mode `0600`) to the current directory (use `--out <path>` to choose the location) and prints the matching public key and its **key id** (the hex SHA-256 of the public key's SPKI DER encoding, which appears as `keyId` next to each signature in the manifest) for reference. Run it outside the app directory, or pass `--out` with a path outside it: with the default `files` patterns, a key file in the app directory is copied into the packaged app. Store the private key as a CI secret, base64-encoded (see [Providing the key in CI](#ci-secrets)) — it never needs to be committed anywhere.

**2. Provide the private key at build/publish time**, preferably via an environment variable in CI:

```sh
# either the PEM file, base64-encoded on one line (the value you store as the CI secret)…
ELECTRON_BUILDER_UPDATE_SIGN_KEY="$(base64 < update-private-key.pem | tr -d '\n')" electron-builder --publish always
# …or a path to the key file (PEM, not encoded)
ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE=/run/secrets/update-private-key.pem electron-builder --publish always
```

No configuration block is required — the environment-variable route is the whole setup. Every generated `latest*.yml` gains a base64 `signature` field plus a `signatures` list (see [What is written](#what-is-written)), and the derived public key is embedded into the app's `app-update.yml` as `updateManifestPublicKey` automatically.

A publishing build with no resolvable key fails instead — at build start, before anything is packed or uploaded, so none of that build's artifacts are published:

```
auto-update manifests must be signed when publishing, but no Ed25519 signing key was found for mac. Generate
one with `electron-builder create-update-key`, then supply it via the ELECTRON_BUILDER_UPDATE_SIGN_KEY (base64-encoded
PEM file) or ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE (path) environment variable, or via updateManifest.signingKey /
updateManifest.signingKeyFile in the build configuration. To publish unsigned manifests anyway, opt out
explicitly with `updateManifest: false`. See https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required
```

A build **without** a publish policy only warns, so local builds keep working while your release pipeline is the thing that has to hold the key. With [`forceCodeSigning`](./code-signing/code-signing.md#the-forcecodesigning-option), every build that emits a manifest requires the key, whether or not it publishes — pull-request builds included.

**3. That's it.** electron-updater picks the public key up from `app-update.yml` and enforces verification from the first update check.

## Providing the key in CI {#ci-secrets}

`ELECTRON_BUILDER_UPDATE_SIGN_KEY` takes the private key file **base64-encoded**, so the secret is a single line of `A-Z`, `a-z`, `0-9`, `+`, `/` and `=`. Masked and hidden CI variables need exactly that — GitLab, for example, refuses to mask a value that spans several lines or contains spaces, and Bitbucket cannot store line breaks at all. Encode the file once and store the output as the secret:

| Platform | Command |
| --- | --- |
| macOS, Linux | `base64 < update-private-key.pem \| tr -d '\n'` |
| Linux (GNU coreutils) | `base64 -w0 update-private-key.pem` |
| Any OS with OpenSSL | `openssl base64 -A -in update-private-key.pem` |
| PowerShell | `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path update-private-key.pem)))` |

To sign with **several keys** (see [Key rotation](#key-rotation)), concatenate the PEM files — old key first — and encode the result **once**. Encoding each file separately and joining the outputs does not work:

```sh
cat update-key.old.pem update-key.new.pem | base64 | tr -d '\n'
```

Then expose the secret to the build — in GitHub Actions, for example:

```yaml
env:
  ELECTRON_BUILDER_UPDATE_SIGN_KEY: ${{ secrets.ELECTRON_BUILDER_UPDATE_SIGN_KEY }}
```

On GitLab, add it under **Settings → CI/CD → Variables** as a variable of type *Variable* with the visibility *Masked and hidden*.

The value is checked before anything is signed, and a value that does not pass fails the build with an error that never prints it:

- a raw PEM;
- a value that is not standard base64 — surrounding quotes, URL-safe `-`/`_` characters, missing `=` padding, a truncated copy, or separately encoded keys joined together;
- a value that does not decode to complete PEM private keys — only the key body between the `-----BEGIN`/`-----END` lines, a value encoded twice, or a file path.

Line breaks in the value are ignored, so wrapped `base64` output works too, but GitLab will not mask it — hence the `tr -d '\n'`. Do not use `certutil -encode` on Windows, which adds `-----BEGIN CERTIFICATE-----` lines (use the PowerShell command above), and note that GNU `base64` reads `-i` as `--ignore-garbage`, not as the input file.

To keep the key in a file instead — a Docker or Kubernetes secret, or a file your CI mounts — point `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` at the PEM file; files are not base64-encoded.

## Configuration reference

Instead of (or in addition to) the environment variables, you can configure signing in the [build configuration](../configuration.md) — at the top level, or per platform (e.g. under `linux` or `win`) to sign only some platforms' manifests:

```yaml
updateManifest:
  # Ed25519 private key(s), PEM (PKCS#8). Secret — prefer ELECTRON_BUILDER_UPDATE_SIGN_KEY (base64-encoded) in CI.
  # A string (which may contain several concatenated PEM blocks) or an array of strings.
  signingKey: null
  # Path(s) to file(s) containing private key(s). Alternative to signingKey. String or array.
  # Relative paths resolve against the project directory.
  signingKeyFile: null
  # Public key(s) (PEM or base64 SPKI) embedded into app-update.yml as the updater's trust list.
  # Optional — derived automatically from the private key(s) when omitted. String or array.
  # When set, it must include a signing key, or a publishing build fails (see below).
  publicKey: null
  # Lets a publishing build sign only with keys that are not in publicKey: a deliberate cutover
  # release. Only warns then. Ignored when publicKey is not set.
  allowSigningKeyOutsideTrustList: false
```

The whole option may instead be set to `false`, the only opt-out:

```yaml
updateManifest: false # publishes UNSIGNED manifests; warns on every build
```

Key resolution order is: `signingKey` → `signingKeyFile` → `ELECTRON_BUILDER_UPDATE_SIGN_KEY` → `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE`. The first source that is set wins, but that source may provide **several keys**:

| Source | Several keys |
| --- | --- |
| `signingKey` | concatenate the PEM blocks (`cat a.pem b.pem`), or use an array in config |
| `ELECTRON_BUILDER_UPDATE_SIGN_KEY` | base64-encode the concatenated PEM files once: `cat a.pem b.pem \| base64 \| tr -d '\n'` (see [Providing the key in CI](#ci-secrets)) |
| `signingKeyFile` | an array of paths in config |
| `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` | join the paths with the OS path delimiter: `a.pem:b.pem` on Linux/macOS, `a.pem;b.pem` on Windows |

A relative `signingKeyFile` path resolves against the project directory (where the build configuration lives), like every other path in the configuration; a relative `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE` resolves against the current working directory, as environment-variable paths usually do.

Every key must be a distinct Ed25519 key; duplicates and other key types fail the build, and so do more than 16 keys, the most signatures a manifest may carry. When several keys are configured, **each manifest is signed by all of them** and the trust list embeds all of their public keys — this is the dual-signing used during [key rotation](#key-rotation).

An explicit `publicKey` takes precedence over derivation and is embedded as-is; a private key there fails the build, whatever its PEM label. Use it to trust keys you do not (yet) sign with — for example the *next* key ahead of a rotation. It must also list at least one of the keys the build signs with: otherwise installs of that release reject manifests signed with the current key(s), and every later release has to be signed by a listed key. A publishing (or `forceCodeSigning`) build in that state fails at build start with an `InvalidConfigurationError` naming the key ids on both sides (any other build only warns). For a deliberate cutover release — signed with the old key, which the installs in the field trust, but embedding only the new one — set `allowSigningKeyOutsideTrustList: true`; the build then publishes and logs a warning. When `publicKey` is not set the trust list is derived from the signing keys, so this check does not apply.

A `publicKey` on its own does **not** satisfy the signing requirement — electron-builder still has no key to sign with, so a publishing build fails. An HSM/KMS-style signer that signs `latest*.yml` in a later step of its own therefore either builds without a publish policy (and without `forceCodeSigning`), where the requirement only warns and the unsigned manifest is written locally for it to sign, or keeps publishing with `publishAutoUpdate: false` on every publish provider — electron-builder then uploads the artifacts and embeds the `publicKey`, but writes no `latest*.yml`, so the external step has to generate the manifest too. See [Key storage](./key-rotation.md#key-storage).

At runtime you can also set the trust list on the updater directly; it overrides the value from `app-update.yml`:

```ts
import { autoUpdater } from "electron-updater"
autoUpdater.updateManifestPublicKey = "-----BEGIN PUBLIC KEY-----\n…" // or an array of keys
```

## Opting out

Set `updateManifest: false` — at the top level, or under a platform key — to publish unsigned manifests. This is the only opt-out, and every build that produces a manifest logs a warning naming the consequence.

```yaml
updateManifest: false
```

Two properties are worth knowing:

- **It short-circuits the environment variables.** A leftover `ELECTRON_BUILDER_UPDATE_SIGN_KEY` in CI cannot re-enable signing behind the back of the opt-out, so `false` means unsigned everywhere, deterministically.
- **A platform value wins over the root**, so `linux: { updateManifest: false }` opts out for Linux only while a root signing config still covers the other platforms — and the converse works too. A platform value of `null`, on the other hand, falls back to the root rather than opting out.

The requirement is also waived, without any configuration, where no manifest is emitted at all: a build whose publish providers all set `publishAutoUpdate: false`, a build whose targets write no update info (for example only snap, flatpak, MSI/MSIX, portable, mas/pkg or plain archives), and any build without a publish policy or `forceCodeSigning` (which only warns).

:::danger[Opting out is not reversible for a release line]
Once a release embeds a public key, its installs are **fail-closed**: an unsigned manifest is rejected with `ERR_UPDATER_MANIFEST_NOT_SIGNED` and those installs stop updating entirely. Do not switch to `updateManifest: false` after shipping signed manifests, and make sure *every* pipeline that can publish a release — including a hotfix built from a laptop — has the key.
:::

Legitimate reasons to opt out: an app that does not auto-update at all. A pipeline that signs `latest*.yml` itself in a later step should **not** opt out — `false` also drops `updateManifest.publicKey`, so installs would embed no trust list and never verify those signatures; see [Key storage](./key-rotation.md#key-storage) for its two routes.

## What is written

`app-update.yml` gains `updateManifestPublicKey`: a single string when one key is trusted (unchanged from the single-key format), a YAML list when several are.

Each signed `latest*.yml` gains:

```yaml
signature: b0Qk…               # legacy single field: the FIRST signing key's signature
signatures:
  - keyId: 3f9c…e1             # hex SHA-256 of the signing key's public key (SPKI DER), as printed by create-update-key
    signature: b0Qk…           # same value as `signature` above
  - keyId: a71d…04             # one more entry per additional signing key
    signature: Xr2w…
```

Both fields are always written, even with a single key, so the manifest shape does not change when a second key is added. Each entry signs the same payload; the `keyId` lets an updater holding several trusted keys pick the matching signature directly, and lets you tell at a glance which keys signed a release.

Before any manifest is written, each one is read back the way electron-updater parses it and verified with every signing key, so a manifest that would not verify is never written or uploaded. To check a finished build — for example after an external step signed its manifests — run [`electron-builder verify`](../cli.md#verify): it verifies every manifest against the trust list each packaged app embeds, and every file it lists against the artifacts.

## What is signed

Every signature covers the integrity-critical fields of the manifest: `version`, `stagingPercentage`, `minimumSystemVersion` (its absence is signed too, so an OS-version gate cannot be added or removed after signing), `allowCatalogSignature` when it is `true` (written for `win.allowCatalogSignature`; a manifest without it and one with `false` have the same signed payload), every file entry's `url`, `sha512`, and `size` (and its `blockMapUrl` when present), and — for the NSIS web installer — every `packages` entry's `path`, `sha512`, `size`, `blockMapSize`, and `isAdminRightsRequired` (all in a canonical, order-independent form). Cosmetic fields — `releaseName`, `releaseNotes`, and `releaseDate` — are not covered, so they remain editable after publishing without invalidating the signature. A covered field is not: setting or changing `stagingPercentage` for a [staged rollout](./auto-update.md#staged-rollouts), for example, means signing the manifest again. To change a covered field after publishing, edit the file and [re-sign it](#re-signing-a-published-manifest). The `signature`/`signatures` fields themselves (including `keyId`) are not part of the signed payload, so signatures can be added or removed without invalidating the others.

`files[].isAdminRightsRequired` is intentionally not signed either. It decides only how electron-updater starts the already hash-verified installer (directly, or through `elevate.exe` and its UAC prompt) and whether the [automatic install at launch](./auto-update.md#per-target-behavior) skips the update (it does for `true`). Its value never changes what gets installed, and leaving it unsigned lets you correct a misconfigured value in `latest.yml` after publishing without re-signing.

The canonical form is injective: every string value is JSON-quoted (so a value can never contain an unescaped newline or tab and cannot impersonate another record), numbers are written bare (only finite ones are accepted, see below), and an absent optional field is encoded differently from an empty one. Two manifests therefore produce the same signed bytes only if every covered field is identical.

A signed manifest must also have the shape the signature is meant to protect. Before trying any key, the updater rejects a manifest whose `files` list is empty or missing, whose `version`, `files[].url`/`sha512`, `minimumSystemVersion` or `packages` entries are not plain strings/numbers, whose `stagingPercentage`, sizes or `blockMapSize` are not finite numbers (`.nan` and `.inf` in YAML), whose `allowCatalogSignature` is not a boolean, whose signed string fields contain control characters, or that carries more than 16 distinct signatures (a value that does not decode to the 64 bytes of an Ed25519 signature is not counted, and never tried), with `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID` naming the problem. In particular, the deprecated top-level `path`/`sha512` fields (an unsigned mirror of `files[0]`) are never used to download a verified update. electron-builder applies the same checks when signing, so a build cannot produce a signed manifest that its updaters would refuse.

## What a signed manifest does not cover {#what-a-signed-manifest-does-not-cover}

A signature proves that a key the install trusts signed the manifest's covered fields. Nothing in them says when it was signed, or for which channel or app, so an install accepts any manifest signed with a key it still trusts, whichever of them the feed serves:

- **Older releases.** The signed `latest*.yml` of an older release verifies too. An install with `allowDowngrade` on installs it and goes back to that release, with no user action under the default `autoDownload` and `autoInstallEvent` settings. The exception is a Linux `.rpm` update installed with bare `rpm` (used only when `zypper`, `dnf` and `yum` are all absent), which fails on an older package. Setting `autoUpdater.channel` turns `allowDowngrade` on; set `autoUpdater.allowDowngrade = false` after it to refuse downgrades.
- **No newer release.** Without `allowDowngrade`, an older signed manifest makes the update check report no update, so installs stay on their version for as long as the feed serves it.
- **No revocation or expiry.** A signed manifest stays valid for as long as a key that signed it is in the install's trust list. Pausing a [staged rollout](./auto-update.md#staged-rollouts) (re-signing with `stagingPercentage: 0`) or superseding a broken release with a higher version does not invalidate its earlier signed manifest, which can be served again to every install still below that version. Removing the key from the trust list, through a [key rotation](#key-rotation), is the only way to stop installs from accepting manifests it signed.
- **No channel or app binding.** A manifest signed for another channel, or for another app signed with the same key, also verifies when served as `latest*.yml`. Use a key per app.

Installs without a key verify nothing, and their feed is the trust anchor. These builds embed no key: a build with `updateManifest: false`; a build that needed no signing key and had none, which is one without a publish policy or `forceCodeSigning` (it only warns) or one whose publish providers all set `publishAutoUpdate: false`, unless it sets `updateManifest.publicKey`; and an app with no `app-update.yml` that sets no `updateManifestPublicKey` at runtime.

On Windows, a signed manifest also binds the package that electron-updater passes to an `nsis-web` installer by its path, SHA-512 and size (see [Web Installer](../nsis.md#web-installer)), so don't set `updateManifest: false` for `nsis-web` apps.

## Re-signing a published manifest {#re-signing-a-published-manifest}

Cosmetic fields can be edited in a published `latest*.yml` as they are, but changing a signed field — raising `stagingPercentage` during a staged rollout, adding a `minimumSystemVersion`, pointing a file `url` at a different host — invalidates its signatures, and every install that embeds a public key then refuses the update with `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID`. Rather than rebuilding, edit the file and sign it again from the project directory. Like `electron-builder publish`, the command reads the project's electron-builder configuration (`-c` / `--config` picks a different file), and it takes the key(s) from the same place the build does: `updateManifest.signingKey` / `updateManifest.signingKeyFile` (the platform's own `mac.updateManifest` / `win.updateManifest` / `linux.updateManifest` first), then `ELECTRON_BUILDER_UPDATE_SIGN_KEY` / `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE`. There is no flag that takes key material.

```sh
# keys from the configuration or the environment, exactly as in a build
npx electron-builder sign-update-manifest dist/latest.yml dist/latest-mac.yml dist/latest-linux.yml

# a different config file, or an inline override of a single setting (relative key files resolve against the project directory)
npx electron-builder sign-update-manifest latest.yml -c electron-builder.release.yml
npx electron-builder sign-update-manifest latest.yml -c.updateManifest.signingKeyFile=keys/update-key.pem
```

The platform of each manifest follows from its name, as the build writes it: `<channel>-mac.yml` is macOS, `<channel>-linux.yml` and `<channel>-linux-<arch>.yml` are Linux, and `<channel>.yml` is Windows. Each file is parsed the way electron-updater parses it, its existing `signature`/`signatures` fields are dropped, and it is checked against the same shape rules the updater applies (a manifest the updater would reject is never signed). Like a publishing build, it refuses signing keys of which none is in an explicit `updateManifest.publicKey`, unless `updateManifest.allowSigningKeyOutsideTrustList` marks a cutover release (without a `publicKey`, the trust list is derived from the signing keys, so there is nothing to refuse). It is then signed by every configured key (several keys dual-sign, as in a build) and written back in place in the format a build writes: every other field keeps its value and position, and `signature` plus `signatures` come last. YAML comments are not preserved. A manifest that is not a regular file is refused, a symlink included: it would overwrite the link's target. When several files are given, all of them are signed before any is written, so one invalid manifest leaves every file untouched. Without a key, or with `updateManifest: false`, the command fails with an error naming the key sources; errors name the configuration field or environment variable a key came from, and key material itself is never printed.

To check an edited file without writing anything, pass `--verify`. It runs the same manifest check as [`electron-builder verify`](../cli.md#verify), with the trust list it uses when no packaged app is at hand: the public keys in `updateManifest.publicKey` (the platform's own block first). Like `verify`, it uses public keys only and never loads a signing key, so it fails with an error naming `updateManifest.publicKey` when that is not set, also when the build derives its trust list from the signing keys. A manifest that `updateManifest: false` opts out of is skipped, and so is one that no trusted key validates when `updateManifest.allowSigningKeyOutsideTrustList` marks a cutover release — unless the trust list was given on the command line, which is always checked exactly as given: every `-c.<platform>.updateManifest.publicKey=...` for that platform's manifests, otherwise every `-c.updateManifest.publicKey=...` (also when the configuration has a platform block), never merged with the configured keys; any other manifest that is unsigned or not signed by a trusted key makes the command exit non-zero, naming the file:

```sh
npx electron-builder sign-update-manifest latest.yml --verify
npx electron-builder sign-update-manifest latest.yml --verify "-c.updateManifest.publicKey=$(cat update-public-key.pem)"
```

`sign-update-manifest --verify` is the per-file check after an edit; [`electron-builder verify`](../cli.md#verify) is the whole-output check of a build, which also checks each manifest against the trust list the packaged apps embed and every file it lists against the artifacts.

Upload the re-signed file to the update feed afterwards; the command does not publish.

### After a file changed {#re-signing-after-a-file-changed}

The signature covers each listed file's `sha512` and `size`, and electron-updater checks a download against both: a full download stops once it receives more bytes than the declared size, and a file whose `sha512` differs is rejected. A release step that changes an artifact after the build — signing a Linux package with its distribution's tools, or signing a Windows installer again — therefore needs a manifest that describes the changed file, signed again. `sign-update-manifest` checks every listed file it finds and refuses to sign a manifest whose `sha512` or `size` does not match the file. It looks for them as [`electron-builder verify`](../cli.md#verify) does: next to the manifest, then — for a manifest inside the build output folder (`directories.output`, `dist` by default) — in its target folder and the output folder itself, where a further publish provider's `dist/<provider>/latest.yml` finds its artifacts. A file is found by the file name in its `url`, or by the GitHub-safe form of a local name (spaces replaced by `-`: a GitHub manifest lists `My App Setup 1.0.0.exe` as `My-App-Setup-1.0.0.exe`), regular files only, never through a symlink. A file found by its name is checked as it is: an unchanged copy of the original artifact elsewhere in those folders does not stand in for it. A listed file that is not found at all is refused when the folders hold other files of the release (another listed file, or a file with the same extension), since it cannot be checked — a GitHub manifest can list a name the build generated for a `productName` with characters GitHub does not allow, and the local file then has to be given that listed name, the name it is uploaded under. When they hold none of them, as when an edit such as `stagingPercentage` is signed away from the build output, the manifest is signed with a warning that the files were not checked. Pass `--rehash` to take the `sha512` and `size` of every `files` entry from the file instead; every listed file then has to be found. Then check the whole output:

```sh
npx electron-builder sign-update-manifest dist/latest-linux.yml --rehash
npx electron-builder verify dist
```

`--rehash` also updates the deprecated top-level `sha512` (and Windows `sha2`) that the build writes for old electron-updater versions. It does not write block maps: a file with a `.blockmap` next to it is downloaded in full by installs updating to this release until the block map is generated from the changed file (a warning names it). Generate the block map before running `--rehash`, or run `--rehash` again afterwards: a `files[].blockMapSha512` in the manifest, which electron-builder writes for every `.blockmap` it publishes, is taken from the `.blockmap` next to the listed file, also for a file that already matches its entry, and is removed from the entry of a changed file that has no `.blockmap` next to it. electron-updater 7.0.0-alpha.15 and later download the update in full when the block map they get does not match that value. An entry without `blockMapSha512` does not gain one. An nsis-web `packages` entry declares the size of the block map embedded in its package, which is not recomputed, so a package that changed after the build has to be rebuilt.

### Without electron-builder {#re-signing-without-electron-builder}

A release step that has no electron-builder project at hand can do the same with a short Node.js script, using `builder-util-runtime` (the version that comes with the electron-builder that built the release) and `js-yaml`. It takes the `sha512` and `size` of every listed file from the file next to the manifest, checks the manifest the way the updater does, and signs it with the key file(s) named in `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE`, the variable the build reads; it never looks for a key anywhere else. Make any other edit, such as `stagingPercentage`, in the file before running it:

```js
// resign-update-manifest.mjs — usage: ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE=update-private-key.pem node resign-update-manifest.mjs dist/latest.yml
import { createHash, createPrivateKey, sign } from "node:crypto"
import { createReadStream, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { basename, delimiter, dirname, join } from "node:path"
import { canonicalizeForSigning, createManifestSignatureEntry, validateSignedManifestShape } from "builder-util-runtime"
import { dump, load } from "js-yaml"

// every key the release was signed with, in the same order: PEM files separated by ":" (";" on Windows), one key per file
const keyFiles = (process.env.ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE ?? "").split(delimiter).map(it => it.trim()).filter(it => it.length > 0)
const [file] = process.argv.slice(2)
if (file == null || keyFiles.length === 0) {
  throw new Error("usage: ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE=update-private-key.pem node resign-update-manifest.mjs dist/latest.yml")
}

async function digest(path, algorithm, encoding) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
  }
  return hash.digest(encoding)
}

const info = load(readFileSync(file, "utf8"))
delete info.signature
delete info.signatures
// every listed file, from the file of the same name next to the manifest (never through a symlink)
for (const entry of info.files ?? []) {
  const local = join(dirname(file), basename(String(entry.url).split(/[?#]/)[0]))
  const stats = lstatSync(local)
  if (!stats.isFile()) {
    throw new Error(`${local} is not a regular file`)
  }
  entry.sha512 = await digest(local, "sha512", "base64")
  entry.size = stats.size
  // not signed: the block map electron-updater checks, from the .blockmap next to the file, or no check when there is none
  if (entry.blockMapSha512 != null) {
    const blockMap = lstatSync(`${local}.blockmap`, { throwIfNoEntry: false })
    if (blockMap?.isFile()) {
      entry.blockMapSha512 = await digest(`${local}.blockmap`, "sha512", "base64")
    } else {
      delete entry.blockMapSha512
    }
  }
  // the deprecated top-level descriptor, when the build wrote one for this file
  if (info.path === entry.url && info.sha512 != null) {
    info.sha512 = entry.sha512
    if (info.sha2 != null) {
      info.sha2 = await digest(local, "sha256", "hex")
    }
  }
}
const problem = validateSignedManifestShape(info)
if (problem != null) {
  throw new Error(`${file} cannot be signed: ${problem}`)
}

const payload = Buffer.from(canonicalizeForSigning(info), "utf8")
const keys = keyFiles.map(keyFile => createPrivateKey(readFileSync(keyFile)))
const signatures = keys.map(key => createManifestSignatureEntry(key, sign(null, payload, key).toString("base64")))
info.signature = signatures[0].signature
info.signatures = signatures
writeFileSync(file, dump(info, { lineWidth: -1, noRefs: true }))
```

Before uploading, run [`electron-builder verify`](../cli.md#verify) on the output from the project directory (`npx electron-builder verify dist`): it checks the new signature against the trust list and the `sha512` and `size` of every listed file against the artifacts. The script leaves nsis-web `packages` entries and block maps as they are, as `--rehash` does, and sets `files[].blockMapSha512` the way `--rehash` does, except that it rehashes every listed file: an entry loses a `blockMapSha512` whenever there is no `.blockmap` next to its file, so generate the block maps from the changed files first.

## Verification behavior in electron-updater

When at least one public key is configured (embedded or set at runtime), verification is enforced on every update check, for every provider. The manifest is accepted when **any trusted key validates any of its signatures** (`signatures` entries tagged with that key's id are tried first, then every other signature, since a `keyId` is not signed):

| Manifest state | Result |
| --- | --- |
| At least one signature validates against a trusted key | Update proceeds |
| No `signature` and no `signatures` | Error `ERR_UPDATER_MANIFEST_NOT_SIGNED` |
| Signed, but tampered or signed only by keys the install does not trust | Error `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID` |

Both errors are emitted through the updater's regular `error` event and abort the update **before any download begins**.

The trusted keys are those of `autoUpdater.updateManifestPublicKey` when it holds a key, otherwise the `updateManifestPublicKey` of `app-update.yml`. Every entry of that trust list must be an Ed25519 public key (blank strings are skipped): an entry that is not one, such as a malformed key or a private key, fails the update check with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY` whether or not the manifest is signed, even when another entry would verify the manifest. An install has no key, and skips verification with a warning, only when `autoUpdater.updateManifestPublicKey` is `null` or `undefined`, an empty or blank string, or a list of such strings, and `app-update.yml` does not exist (reading it fails with `ENOENT`) or is a mapping without `updateManifestPublicKey` (or with `null`). Every other case without a usable key fails the update check: an `autoUpdater.updateManifestPublicKey` that is not a string or a list of strings (such as a `Buffer` or a `KeyObject`) and an `updateManifestPublicKey` in `app-update.yml` that holds no key (an empty string or list, or a value that is not a string or a list of strings) fail it with `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`, and an `app-update.yml` that cannot be read for any other reason, or that does not parse to a mapping (an empty file, a scalar, a list), fails it with `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE` (see [An update manifest key that cannot be read fails the update check](../migration/v27-runtime-changes.md#unreadable-update-manifest-key)).

Some settings take effect only in a manifest that was verified this way. `allowCatalogSignature: true` (written for [`win.allowCatalogSignature`](../win.md)) lets the NSIS updater accept an installer whose signature Windows reports from a security catalog, when the catalog signer matches `publisherName`; without a trusted key, or for a manifest that was not verified, it is ignored with a warning. Since it is signed, changing it later means re-signing or republishing `latest.yml`. `files[].blockMapSha512`, which electron-builder writes for every `.blockmap` it publishes, is not signed: the signature (the `EBUM1` signing format) does not cover it, so a signed manifest verifies the same with or without it, and it can be added or changed without re-signing. electron-updater checks the new block map against it when it is present and downloads the update in full on a mismatch. Because it is not signed, that check only catches a block map that changed while `latest*.yml` did not (for example on a separate block map host); whichever block map is used, an update is installed only when it matches the signed `sha512`.

:::warning[The hazard is turning it off, not turning it on]
Verification is enforced by the *installed* app, and since signing is on by default there is nothing to roll out — your first build already embeds the public key and signs its manifests. Older installs without the key simply skip verification. What matters from then on is that every future manifest is signed: publishing an unsigned one makes every install that carries the key refuse the update.
:::

## Key rotation

An install trusts the **list** of public keys embedded in its `app-update.yml`, and a manifest can carry a signature from **each** of several keys. Rotation therefore needs no flag day:

1. **Bridge release(s):** configure both the **old** and the **new** private key (old first, so it also fills the legacy `signature` field), e.g. `ELECTRON_BUILDER_UPDATE_SIGN_KEY_FILE=old.pem:new.pem`, or `ELECTRON_BUILDER_UPDATE_SIGN_KEY` holding the output of `cat old.pem new.pem | base64 | tr -d '\n'`. Manifests are then dual-signed and `app-update.yml` trusts `[old, new]`. Installs in the field verify via the old signature; once updated they trust both keys.
2. **Keep dual-signing** for as long as you want installs that predate the first bridge release to be able to update.
3. **Drop the old key** from the environment. Manifests are signed by the new key only; every install that took a bridge release keeps verifying. Installs that never did stop updating (`ERR_UPDATER_MANIFEST_SIGNATURE_INVALID`) and must be reinstalled or served from a separate feed still signed with the old key.

Better still, embed the *next* key before you need it: set `updateManifest.publicKey` to `[current, next]` and keep the next private key offline. Replacing the current key is then a switch to the next key at once, with no bridge release. A key verifies every manifest signed with it for as long as installs list it, so remove a key you replace from the list as fast as adoption allows. The full procedure — including replacing a key at once, key storage advice, and the equivalent steps for Windows, macOS, and Linux code-signing keys — is in the [Key Rotation](./key-rotation.md) runbook.

## Related: Linux package signature enforcement

On Linux, the manifest signature is what makes an update authentic. electron-updater checks the downloaded file against the manifest's `sha512`, and no package-level signature check backs that up by default: an AppImage has none, and a `.deb` has none whatever `allowUnverifiedLinuxPackages` is set to, because `apt` verifies no signature on a local `.deb` file. Only for `.rpm` updates does `AppUpdater.allowUnverifiedLinuxPackages` (default `true`) control the package manager's own signature check: if you sign your rpm packages, set it to `false` to have `dnf`/`yum` and `zypper` enforce it. Don't set `updateManifest: false` for Linux apps. See [Linux update authenticity](./auto-update.md#linux-update-authenticity) and [Security & Hardening](./security.md#update-security-electron-updater).
