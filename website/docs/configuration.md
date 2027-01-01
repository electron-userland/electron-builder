---
title: "Configuration"
---

{!./partials/_upgrading-from-v26.md!}

electron-builder configuration can be defined

* in the `package.json` file of your project using the `build` key on the top level:
   ```json
   "build": {
     "appId": "com.example.app"
   }
   ```
* or in a file. The first of `electron-builder.yml`, `.yaml`, `.json`, `.json5`, `.toml`, `.js`, `.cjs` and `.ts` in the project directory is used. Any other file, such as `electron-builder.config.js` or an `.mjs` file, needs the `--config <path>` option.
   ```yaml
   appId: "com.example.app"
   ```

    `json`, [json5](http://json5.org), [toml](https://github.com/toml-lang/toml) or `js`/`ts` (exported configuration or function that produces configuration) formats are also supported.

    :::tip
    If you want to use a `js` file, do not name it `electron-builder.js`. It will [conflict](https://github.com/electron-userland/electron-builder/issues/6227) with the `electron-builder` package name. Name it `electron-builder.config.js`, for example, and pass it with `--config`.
    :::

    :::tip
    If you want to use [toml](https://en.wikipedia.org/wiki/TOML), install it with `npm install toml --save-dev`.
    :::

Only one of them is read, they are not merged: the `--config` file if given, else the `build` key of `package.json`, else the `electron-builder.*` file. Options given on the command line, such as `-c.appId=com.example.app`, or in the `config` object of the [programmatic API](programmatic-usage.md) override it.

Most of the options accept `null` — for example, to explicitly set that DMG icon must be default volume icon from the OS and default rules must be not applied (i.e. use application icon as DMG icon), set `dmg.icon` to `null`.

## Artifact File Name Template

`${ext}` macro is supported in addition to [file macros](./file-patterns.md#file-macros).

## Environment Variables from File

Env file `electron-builder.env` in the current dir ([example](https://github.com/motdotla/dotenv-expand/blob/1cc80d02e1f8aa749253a04a2061c0fecb9bdb69/tests/.env)). Supported only for CLI usage.

## Effective Configuration

Before packaging, electron-builder writes the resolved configuration to `builder-effective-config.yaml` in the output directory (`directories.output`, `dist` by default). It is the merged result of the `build` key or the config file, presets and CLI overrides, plus values detected during the build such as `electronVersion`. The configuration as read, without the detected values, is also written to the debug log (`DEBUG=electron-builder`).

In the file and in the debug log, the value of every field whose name contains `password`, `token`, `secret`, `auth`, `credential`, `apikey` or `passphrase` or ends in `key`, ignoring case, `-` and `_` (such as `updateManifest.signingKey`), and of every `cscLink`, `cscInstallerLink` (including `snapcraft.cscLink`, the Snap Store login), `pkcs11KeyUri` (its `pin-value` is the token PIN), `keyContainer` and publish `requestHeaders` (whatever the header names, such as `Cookie`) is masked, at any depth: a string is written as a fingerprint, so you can still tell whether two values of one build are equal, and any other value as `<stripped sensitive data>`. In every other string, a run of text without whitespace that contains `//` is read as a URL from its first `//` on, and one without `//` whose text before its first `@` has a `:` (such as the proxy `user:password@proxy.example.com:8080`, after an optional `name=` prefix such as `--proxy=`) is read as user info and the rest of a URL. The user info (up to the last `@`, so that a `/`, `?`, `#` or `@` anywhere in the password is covered too) and then the value of every query parameter (after a `?`, up to a `#`) are written as `<redacted>`, and the parameter names are kept. A parameter whose value is empty or only `=` padding, such as the bare base64 tokens in `?YWI=` and `?dGVzdA==`, is written as `<redacted>` as a whole, and so is a name with an empty value (`?token=`), which cannot be told apart from them. An `@` that is not the end of user info cannot be told apart from it, so it masks the text before it too: the scoped npm path `https://registry.example.com/npm/@scope/pkg` is written as `https://<redacted>@scope/pkg`, the npm alias `npm:package@1.0.0` as `<redacted>@1.0.0`, and `https://example.com/?email=a@b.com&token=abc` as `https://<redacted>@<redacted>&token=<redacted>` (when the text up to that `@` has a `?` and no `#` after it, the text after the `@` up to the next `#` is masked as the rest of that query). `user@host`, `git@github.com:owner/repo.git` and an email address stay as they are. For example, the `npmArgs` entry `--registry=https://user:password@host/npm/?token=abc` is written as `--registry=https://<redacted>@host/npm/?token=<redacted>`. Anything else is written as it is, so a secret under another name that is not part of such a URL is not masked, for example in the options of a custom publish provider, `extraMetadata`, environment variables or `npmArgs`.

By default the file is written only for local interactive builds, not on CI or when stdout is piped. Set `writeEffectiveConfig` to `true` to always write it (e.g. `electron-builder -c.writeEffectiveConfig=true` in a CI step), or to `false` to never write it.

## How to Read Docs

* Name of optional property is normal, **required** is bold.
* Type is specified after property name: `Array<String> | String`. Union like this means that you can specify or string (`**/*`), or array of strings (`["**/*", "!foo.js"]`).

### Common Configuration

  {!./app-builder-lib.Interface.CommonConfiguration.md!}

---

## Overridable per Platform Options

Following options can be set also per platform (top-level keys [mac](mac.md), [linux](linux.md) and [win](win.md)) if need.

## Base Configuration

  {!./app-builder-lib.Interface.PlatformSpecificBuildOptions.md!}

## Metadata
Some standard fields should be defined in the `package.json`.

  {!./app-builder-lib.Interface.Metadata.md!}

## Electron Download & Mirror

electron-builder downloads the Electron distribution to package via [`@electron/get`](https://github.com/electron/get). Point it at a mirror (e.g. a corporate proxy or a China mirror) with the `electronGet` option:

```json5
{
  "build": {
    "electronGet": {
      "mirrorOptions": { "mirror": "https://npmmirror.com/mirrors/electron/" }
    }
  }
}
```

:::note[v27: renamed from electronDownload]
This key was `electronDownload` in v26. In v27 it is `electronGet`, reshaped to `@electron/get` v5 options: the flat `mirror` moved under `mirrorOptions.mirror`, `isVerifyChecksum: false` became `unsafelyDisableChecksums: true`, and `cache` / `customDir` / `customFilename` / `strictSSL` / `force` were dropped. `electron-builder migrate-schema` performs the rename. See [v27 Breaking Changes → electronGet](./migration/v27-config-changes.md#electrondownload-electronget).
:::

## Build Version Management
`CFBundleVersion` (macOS) and `FileVersion` (Windows) will be set automatically to `version.build_number` on CI server (Travis, AppVeyor, CircleCI and Bamboo supported).

## Build Hooks

  {!./features/hooks.md!}
