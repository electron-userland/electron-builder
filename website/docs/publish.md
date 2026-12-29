{!./partials/_upgrading-from-v26.md!}

The [publish](./configuration.md#publish) key contains a set of options instructing electron-builder on how it should publish artifacts and build update info files for [auto update](./features/auto-update.md).

`String | Object | Array<Object | String>` where `Object` it is [Keygen](#keygen), [Generic Server](#byo-generic-create-your-own), [GitHub](#github), [S3](#s3), [Spaces](#spaces), [R2](#r2) or [Snap Store](#snap-store) options. Order is important — first item will be used as a default auto-update server. Can be specified in the [top-level configuration](./configuration.md) or any platform- ([mac](mac.md), [linux](linux.md), [win](win.md)) or target- (e.g. [nsis](nsis.md)) specific configuration.

Note that when using a generic server, you have to upload the built application and metadata files yourself.

Travis and AppVeyor support publishing artifacts. But it requires additional configuration for each CI and you need to configure what to publish.
`electron-builder` makes publishing dead simple.

:::info[Publishing is explicit]
electron-builder publishes only when the build is given a publish policy other than `never`: the `--publish` CLI flag (`--publish always`, `--publish onTag`, `--publish onTagOrDraft`) or the `publish` option of the programmatic [`build()`](./programmatic-usage.md#publishing) call. The `publish` key of the configuration, described on this page, only selects the providers. A CI tag, a git tag or an npm script name does not start publishing. See [Implicit `--publish` removed](./migration/v27-build-changes.md#implicit-publish-removed).
:::

If `GH_TOKEN` or `GITHUB_TOKEN` is defined — defaults to `[{provider: "github"}]`.

If `KEYGEN_TOKEN` is defined and `GH_TOKEN` or `GITHUB_TOKEN` is not — defaults to `[{provider: "keygen"}]`.

If `GITHUB_RELEASE_TOKEN` is defined, it will be used instead of (`GH_TOKEN` or `GITHUB_TOKEN`) to publish your release.
- e.g. mac: ``` export GITHUB_RELEASE_TOKEN=<my token> ```
- the `GITHUB_TOKEN` will still be used when your app checks for updates, etc.
- you could make your `GITHUB_TOKEN` "Read-only" when creating a fine-grained personal access token, and "Read and write" for the `GITHUB_RELEASE_TOKEN`.
- "Contents" fine-grained permission was sufficient. (at time of writing - Apr 2024)

:::info[Custom `host`]
`github.host`, `gitlab.host` and `keygen.host` must be an ASCII host name (punycode for an internationalized name), optionally with a port. `gitlab.host` may also have a path, for a GitLab instance under a relative URL root (e.g. `example.com/gitlab`). A value with user info, a query, a fragment, a backslash, `%` or an empty path segment, or a path in `github.host` / `keygen.host`, fails at publish with an `InvalidConfigurationError`. See [the breaking-change note](./migration/v27-build-changes.md#publish-host-must-be-a-host-name).
:::

:::info[Snap store]
The `snap` target publishes to the Snap Store by default, also when the top-level or `linux` `publish` names another provider. To publish the snap elsewhere, set `snapcraft.publish`.
:::

You can publish to multiple providers. For example, to publish Windows artifacts to both GitHub and Bitbucket (order is important — first item will be used as a default auto-update server, so in this example the app will use GitHub as the auto-update provider):

```json
{
  "build": {
    "win": {
      "publish": ["github", "bitbucket"]
    }
  }
}
```

```yaml
win:
  publish:
      # an object provider for github with additional options
    - provider: github
      protocol: https
      # a string provider for bitbucket that will use default options
    - bitbucket
```

### Which settings become the auto-update feed (`app-update.yml`) {#app-update-yml-feed}

The auto-update feed an installed app polls is the **first** provider written to `app-update.yml` inside the packaged app. One packaged app (for example `win-unpacked`, `linux-unpacked` or the `.app` bundle) holds a single `app-update.yml`, shared by every target built from it. Every option of that provider except `awsCredentials` is written to it in plain text, so never put a token in the `publish` configuration: use `private: true` with a `GH_TOKEN` provided at runtime, or a per-user token passed to `setFeedURL` — a token hard-coded in the app's code is just as easy to extract (see [Private GitHub Update Repo](./features/auto-update.md#private-github-update-repo)). The feed is resolved like this:

1. The targets of that app that write update info — NSIS/NSIS web installer, AppX with `electronUpdaterAware`, macOS dmg/zip, AppImage, deb/rpm/pacman — each resolve their own `publish`: the target-level value (e.g. `nsis.publish`) first, then the platform level (`win.publish`), then the top level.
2. If one or more of them emit a manifest under those settings, their first provider that receives the manifest becomes the feed — a provider with `publishAutoUpdate: false` gets no `latest*.yml`, so it is skipped (with `publish: [{ provider: "s3", …, publishAutoUpdate: false }, "github"]` the feed is GitHub). They must agree: two such targets whose first providers differ (for example `nsis.publish` pointing at S3 while an AppX inherits `win.publish: github`, or `dmg.publish` differing from `zip.publish`) would leave some installs polling a feed that never receives their manifest. A publishing build then fails at build start with an `InvalidConfigurationError`; a build without a publish policy logs a warning that publishing will fail, and writes no `app-update.yml` for that app. Configure `publish` once at the platform level, or give the targets the same first provider (later providers may differ). Only what decides the feed is compared — the provider and options such as `url`, `bucket`, `region`, `path`, `owner`, `repo` or `channel`; options that only affect the upload (`publishAutoUpdate`, `timeout`, and for S3-compatible providers `acl`, `storageClass`, `encryption`) may differ.
3. If none of them emits a manifest — only non-updating targets such as snap or portable, or a target with `publish: null` or `publishAutoUpdate: false` on every provider — the platform/top-level `publish` is used.
4. If no level configures `publish` at all, the feed falls back to GitHub when the `repository` field points there (see [GitHub Repository](#github-repository-and-bintray-package)).

For example, with only a target-level setting

```yaml
nsis:
  publish:
    provider: s3
    bucket: my-updates
```

installed NSIS apps poll the S3 bucket and embed the update-manifest trust key. An install that does not call `autoUpdater.setFeedURL()` polls the feed in the `app-update.yml` of the release it runs (in the app's `resources` folder, `Contents/Resources` on macOS): check that file in a release you shipped to see which feed its installs poll.

You can also configure publishing using CLI arguments, for example, to publish the snap to GitHub rather than the Snap Store: `-c.snapcraft.publish=github`. `snapcraft` requires `base`: if your configuration has no `snapcraft` section, also pass `-c.snapcraft.base=core20` (the base the snap target uses when `snapcraft` is not set).

A [custom](#custom-publisher) publish provider can be used if needed.

### Macros {#publish-macros}

In all publish options [File Macros](./file-patterns.md#file-macros) are supported. The files that `afterAllArtifactBuild` returns and the files of `electron-builder publish` are uploaded with the root `publish` configuration and no target platform or arch: there the macros are expanded, except that `${os}` stays as written, with a warning, and `${arch}` is removed. To upload these files to a folder per OS, use `${platform}` (the `process.platform` of the machine that runs electron-builder) or an `${env.NAME}` macro in the root `publish` configuration; `mac.publish`, `win.publish` and `linux.publish` can keep `${os}` for the platform artifacts.

When the build publishes and `afterAllArtifactBuild` is set, the macros of the root `publish` configuration are expanded at build start, so a macro that cannot be expanded (an unset `${env.NAME}`, `${author}` without an author, or an unknown macro) fails the build before anything is packed, also when the hook returns no files. `electron-builder publish` fails on such a macro too, before it uploads anything.

## How to Publish

Excerpt from [CLI Usage](./cli.md) of `electron-builder` command:
```
Publishing:
  --publish, -p  [choices: "onTag", "onTagOrDraft", "always", "never"]
```
CLI `--publish` option values:

| Value          |  Description
| -------------- | -----------
| `onTag`        | on tag push only
| `onTagOrDraft` | on tag push or if draft release exists
| `always`       | always publish
| `never`        | never publish

electron-builder publishes only when the build is given a publish policy: one of the values above, as `--publish` or as the `publish` option of the programmatic `build()` call. `onTag` publishes only a build of a git tag, which electron-builder reads from the CI's tag variable (`GITHUB_REF_TYPE`/`GITHUB_REF_NAME` on GitHub Actions, `CI_COMMIT_TAG` on GitLab, `TRAVIS_TAG`, `APPVEYOR_REPO_TAG_NAME`, `CIRCLE_TAG`, `BITRISE_GIT_TAG`, `BITBUCKET_TAG`). `onTagOrDraft` also publishes a build without a tag, to a GitHub draft release that already exists for the version and to Bitbucket. The name of an npm script does not start publishing, so put the policy into the script:

```json
"release": "electron-builder --publish always"
```

With the GitHub provider, `npm run release` then creates a draft release (unless one exists for the version) and uploads the artifacts to it. A build that publishes auto-update metadata needs the update signing key (`ELECTRON_BUILDER_UPDATE_SIGN_KEY`), see [Signed Update Manifests](./features/signed-update-manifests.md#ci-secrets).

A build that has a publish provider but no publish policy uploads nothing, and warns when it runs for a CI tag, as an npm script named `release`, or on CI with a GitHub or Bitbucket provider. Pass `--publish never` to build without publishing.

### Recommended GitHub Releases Workflow

1. [Draft a new release](https://help.github.com/articles/creating-releases/). Set the "Tag version" to the value of `version` in your application `package.json`, and prefix it with `v`. "Release title" can be anything you want.

    For example, if your application `package.json` version is `1.0`, your draft's "Tag version" would be `v1.0`.

2. Push some commits. Every CI build that runs `electron-builder --publish onTagOrDraft` updates the artifacts attached to this draft.
3. Once you are done, publish the release. GitHub will tag the latest commit for you.

The benefit of this workflow is that it allows you to always have the latest artifacts, and the release can be published once it is ready.

### Continuous Deployment Workflow on Amazon S3 and other non-GitHub

This example workflow is modeled on how releases are handled in Maven (it is an example of one of many possible workflows, you are not forced to follow it).

1. Setup your CI to publish on each commit. E.g. `"dist": "electron-builder --publish always"` in your `package.json`. Provide the update signing key to that step (`ELECTRON_BUILDER_UPDATE_SIGN_KEY`, see [Signed Update Manifests](./features/signed-update-manifests.md#ci-secrets)).
2. Set your version in your application `package.json` to `1.9.0-snapshot` (or `1.9.0-master` or whatever you want your development channel to be named). This will publish a file named `snapshot.yml` and a build named `something-snapshot.exe` (and corresponding for mac) to S3.
3. When you are ready to deploy, simply change your package version to `1.9.0` and push. This will then produce a `latest.yml` and `something.exe` on s3. Usually you'll git-tag this version as well (just to keep track of it).
4. Change the version back to a snapshot version right after, i.e. `1.10.0-snapshot`, and commit it.

## GitHub Repository {#github-repository-and-bintray-package}

Detected automatically using:

* [repository](https://docs.npmjs.com/files/package.json#repository) in the application or development `package.json`,
* if not set, env
    * `TRAVIS_REPO_SLUG`
    * or `APPVEYOR_REPO_NAME`
    * or `CIRCLE_PROJECT_USERNAME`/`CIRCLE_PROJECT_REPONAME`,
* if no env, from `.git/config` origin url.

:::warning[The detected repository ships inside your app]
Whatever is detected here becomes the publish/update destination and, for auto-update-capable targets, is written to `app-update.yml` inside every packaged build - that is where electron-updater looks for updates for the lifetime of that install. A build reports the repository it inferred, including the `source` it came from - at info level when it comes from the `repository` field of `package.json` (deliberate configuration), at warn level when it is picked up from CI environment variables or `.git/config`:

```
• update feed inferred from repository info; it will be used as the publish/update destination
  (written to app-update.yml in auto-update-capable targets) - specify it explicitly to be sure
  it stays under your control  reason=owner and repo not specified in the publish configuration
  source=.git/config provider=github owner=my-org repo=my-app
```

Check that it is the repository you expect, and keep control of it: already-installed copies of your app download the releases of that owner and repository for as long as they run, also after it is renamed, transferred or deleted and GitHub frees the name for re-registration. Set `owner` and `repo` explicitly to avoid depending on detection at all:

```json5
{
  "build": {
    "publish": {
      "provider": "github",
      "owner": "my-org",
      "repo": "my-app"
    }
  }
}
```
:::

# Publishers

## Bitbucket

:::note[v27: authentication mode]
The Bitbucket publisher selects its auth scheme by whether a username is present:

- **With a username** (`bitbucket.username`, or the `BITBUCKET_USERNAME` env var) → HTTP **Basic** auth. Use this for a Bitbucket **app password** or an Atlassian **API token** (the username is your Bitbucket username or Atlassian account email).
- **Without a username** → the token is sent as `Authorization: Bearer <token>` (a repository / project / workspace **access token**). See [v27 Breaking Changes → Bitbucket Bearer auth](./migration/v27-build-changes.md#bitbucket-cloud-publishing-token-without-username-uses-bearer-auth).

If your CI sets `BITBUCKET_TOKEN` to an app password / API token **without** a username, set `BITBUCKET_USERNAME` too, or the request goes out as Bearer and fails authentication.
:::

  {!./builder-util-runtime.Interface.BitbucketOptions.md!}

## Github

:::note[v27: tagNamePrefix replaces vPrefixedTagName]
The GitHub `vPrefixedTagName` boolean was removed — use `tagNamePrefix` to control the tag prefix (defaults to `"v"`; set `tagNamePrefix: ""` for no prefix). `electron-builder migrate-schema` rewrites it. v26 ignored an empty `tagNamePrefix` and tagged `v<version>`; v27 honors it and tags `<version>`. The migrator leaves a `tagNamePrefix: ""` as it is and prints an advisory: set `tagNamePrefix: "v"` to keep `v`-prefixed tags. (GitLab's `vPrefixedTagName` is not affected.)
:::

  {!./builder-util-runtime.Interface.GithubOptions.md!}

## GitLab
  {!./builder-util-runtime.Interface.GitlabOptions.md!}

## Keygen
  {!./builder-util-runtime.Interface.KeygenOptions.md!}

## S3

:::note[v27: choose the credential source with `awsCredentials`]
Publishing to S3 requires `awsCredentials.source`; no credentials are read implicitly. Use `{ "source": "env" }` to read `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`. `AWS_PROFILE`, `AWS_SDK_LOAD_CONFIG` and the `~/.aws` files are not used unless you name a profile. To publish with a named profile, including an IAM Identity Center (SSO) session from `aws sso login`, a `credential_process` or an assume-role profile:

```json
"publish": {
  "provider": "s3",
  "bucket": "my-bucket",
  "region": "us-west-2",
  "awsCredentials": { "source": "profile", "profile": "release" }
}
```

If the publishing role is assumed from an SSO profile through `source_profile` (a `role_arn` + `source_profile = <sso profile>` role profile), opt in with `{ "source": "sso-role-chain", "profile": "<role profile>" }`: electron-builder resolves the SSO profile and each `AssumeRole` hop from the same configured files.

For a bucket name containing dots, set `region`: it is only looked up automatically when publishing. See [v27 Breaking Changes](./migration/v27-build-changes.md#s3-publishing-requires-an-explicit-awscredentialssource).
:::

  {!./builder-util-runtime.Interface.S3Options.md!}

## Snap Store
  {!./builder-util-runtime.Interface.SnapStoreOptions.md!}

## Spaces
  {!./builder-util-runtime.Interface.SpacesOptions.md!}

## R2

To publish to [Cloudflare R2](https://developers.cloudflare.com/r2/):

1. Create an [R2 API token](https://developers.cloudflare.com/r2/api/s3/tokens/) with at least **Object Read & Write** permission on your bucket.
2. Expose its credentials to electron-builder via the `CF_R2_ACCESS_KEY_ID` and `CF_R2_SECRET_ACCESS_KEY` environment variables.
3. Enable [public access](https://developers.cloudflare.com/r2/buckets/public-buckets/) for the bucket via an `r2.dev` subdomain or a custom domain — R2's S3 API endpoint cannot serve unauthenticated downloads, so `electron-updater` cannot download updates from it.
4. Set `publicUrl` to that public base URL.

electron-updater 7 reads the `r2` feed that electron-builder writes into `app-update.yml`. When [`electronUpdaterCompatibility`](./features/auto-update.md#compatibility) includes earlier versions (for example `>=6`), or the app's electron-updater is 7.0.0-alpha.0 to 7.0.0-alpha.4, electron-builder writes a `generic` feed on `publicUrl`, which every electron-updater reads.

Note: files are uploaded with a single PUT request, and R2 limits single-PUT uploads to ~5 GiB per object.

  {!./builder-util-runtime.Interface.R2Options.md!}

## Custom Publisher {#custom-publisher}

To upload artifacts with your own code, set the provider to `custom`. Any other options in the entry are passed to your publisher as is.

```yaml
publish:
  provider: custom
  url: https://updates.example.com
```

electron-builder then loads `electron-publisher-custom.mjs`, `.js` or `.cjs` (checked in that order) from the build resources directory (`directories.buildResources`, `build` by default) and uses the exported class (`export default` or `module.exports`) as the publisher. That directory is excluded from the app by default, so the publisher is not packaged unless your `files` patterns include it explicitly.

The class is created with the publish context and the `publish` entry, and `upload(task)` is called for every artifact and update info file. `task.file` is the path of the file to upload; for update info files `task.fileContent` also holds the content.

```js
// build/electron-publisher-custom.js
class CustomPublisher {
  constructor(context, options) {
    this.options = options
  }

  get providerName() {
    return "custom"
  }

  async upload(task) {
    // upload task.file to this.options.url
  }
}

module.exports = CustomPublisher
```

electron-updater can only read a `custom` feed when the app passes a provider class itself, for example `autoUpdater.setFeedURL({ provider: "custom", updateProvider: MyProvider })`. The provider class returns its feed URL from `Provider.feedBaseUrl` (see [Auto Update](./features/auto-update.md#custom-options-instantiating-updater-directly)). To serve updates from your own server without writing a provider, use the [generic](#byo-generic-create-your-own) provider.

## BYO Generic (create-your-own)
(And maybe submit it upstream in a PR!)
  {!./builder-util-runtime.Interface.GenericServerOptions.md!}
