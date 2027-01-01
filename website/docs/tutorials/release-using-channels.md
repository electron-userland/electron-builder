# Release Using Channels / Auto-Updates With Channels

Channels distribute pre-releases of your application to a chosen set of users, so that you can test a version before everyone gets it. There are three channels, ordered by stability:

| Channel | Version example | Who gets the release |
|---|---|---|
| `latest` | `1.3.2` | all users |
| `beta` | `1.3.2-beta.1` | `beta` and `alpha` users |
| `alpha` | `1.3.2-alpha.1` | `alpha` users |

The channel of a release comes from its version: set `version` in `package.json` to `1.3.2-beta.1` to release a beta, and to `1.3.2` to release it to all users.

Which options make this work depends on where you publish:

- [GitHub Releases](#github): the app sets `autoUpdater.allowPrerelease`.
- [Generic server, S3, Spaces, R2](#file-servers): the build sets `generateUpdatesFilesForAllChannels`, the app sets `autoUpdater.channel`.
- [Bitbucket, Keygen and GitLab](#other-providers).

File names below are those of Windows; macOS and Linux add a suffix, such as `beta-mac.yml` and `beta-linux.yml` (see [Update metadata files](../features/auto-update.md#update-metadata-files)).

## GitHub Releases {#github}

Publish a beta as a GitHub **pre-release**: build it with the environment variable `EP_PRE_RELEASE=true` (or `releaseType: "prerelease"` in the `publish` configuration), or tick "Set as a pre-release" when you publish the draft. The variable and the option do not change a draft that already exists, so tick the box there. A beta published as a normal release can become GitHub's latest release, which all users get.

In the app, set this on every start for users who want betas, before checking for updates:

```js
autoUpdater.allowPrerelease = true
autoUpdater.channel = "beta"
autoUpdater.allowDowngrade = false // setting the channel turned it on
```

- `allowPrerelease` is `true` by default when the installed version is itself a pre-release, and `false` otherwise. An installed `1.1.0-beta.1` therefore gets the next beta without any setting. Once it has updated to the stable `1.1.0`, it gets no more betas unless the app sets `allowPrerelease`.
- With `allowPrerelease: false`, the updater reads only GitHub's latest release. Setting just `channel = "beta"` in a stable app then fails with `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`, because that release has no `beta.yml`. With a [private repository](../features/auto-update.md#private-github-update-repo) the updater falls back to `latest.yml`, so the user gets stable releases only.

With `allowPrerelease: true`, the updater picks the highest version whose tag the channel accepts:

| `channel` | Accepted releases |
|---|---|
| not set, stable version installed | all, custom channels included |
| not set, pre-release installed | as for the channel in the installed version (`beta` for `1.1.0-beta.1`) |
| `latest` | stable |
| `beta` | stable, beta |
| `alpha` | stable, beta, alpha |
| another name, such as `nightly` | only that channel |

The metadata file of a beta is `latest.yml` too: neither `detectUpdateChannel` nor `generateUpdatesFilesForAllChannels` has an effect with GitHub. The updater looks for `beta.yml` in a beta release first and then reads `latest.yml`, so you need no `channel` in the `publish` configuration.

## Generic Server, S3, Spaces and R2 {#file-servers}

The updater reads exactly one file, `<channel>.yml`, and ignores `allowPrerelease`. The build has to write the files of the less stable channels too:

```json
{
  "generateUpdatesFilesForAllChannels": true
}
```

| Version | Files written | Without the option |
|---|---|---|
| `1.1.0` | `latest.yml`, `beta.yml`, `alpha.yml` | `latest.yml` |
| `1.1.0-beta.1` | `beta.yml`, `alpha.yml` | `beta.yml` |
| `1.1.0-alpha.1` | `alpha.yml` | `alpha.yml` |
| `1.1.0-nightly.1` | `nightly.yml` | `nightly.yml` |

Without the option, beta users do not get `1.1.0`, because `beta.yml` still describes the last beta. Users of a custom channel such as `nightly` get stable releases only if you upload a `nightly.yml` for them.

In the app, set this on every start for users who want betas:

```js
autoUpdater.channel = "beta"
autoUpdater.allowDowngrade = false // setting the channel turned it on
```

A build of `1.1.0-beta.1` reads `beta.yml` without any setting, because its channel is stored in the app. A build of `1.1.0` reads `latest.yml`, so a beta user who has updated to it stays on beta only if the app sets `channel`.

The channel file must exist: without a `beta.yml` on the server, the check fails with `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`.

## Bitbucket, Keygen and GitLab {#other-providers}

These providers do not take the channel from the version: without `channel` in the `publish` configuration, a beta build also writes `latest.yml`.

- **Bitbucket** works like a [file server](#file-servers) once the channel is set. The `${channel}` macro takes it from the version:

  ```json
  {
    "generateUpdatesFilesForAllChannels": true,
    "publish": {
      "provider": "bitbucket",
      "channel": "${channel}"
    }
  }
  ```

- **Keygen** names its stable channel `stable`, and the updater reads `stable.yml` by default. Set `channel` to `stable`, `beta` or `alpha` for each release. A `stable` release writes only `stable.yml`, also with `generateUpdatesFilesForAllChannels`.
- **GitLab**: the updater always reads the project's latest release, whatever its channel. Do not publish betas in the project that stable users update from.

## Moving a User Between Channels

To move a user to beta, set the options above and check for updates. Keep `allowDowngrade` off: otherwise a user on `1.1.0` is moved back to `1.1.0-beta.1` if `beta.yml` on your file server still describes that beta.

To move a user back to stable, either wait until a stable version higher than the installed beta is released, or go back to the current stable version with a downgrade. Set this on every start until the stable version is installed, because an installed beta follows its own channel by default:

```js
autoUpdater.allowPrerelease = false // GitHub only
autoUpdater.channel = "latest" // "stable" with Keygen; also sets allowDowngrade to true
```

To wait instead, set `autoUpdater.allowDowngrade = false` after these lines.

:::warning[Setting the channel allows downgrades]
Setting `autoUpdater.channel` also sets `autoUpdater.allowDowngrade` to `true`, so the app then installs any release whose version is lower than its own, from any channel. That includes an older release whose signed `latest*.yml` is served again: a [signed update manifest](../features/signed-update-manifests.md#what-a-signed-manifest-does-not-cover) does not stop a downgrade. If users should not go back to an older release, set `autoUpdater.allowDowngrade = false` after setting the channel.
:::
