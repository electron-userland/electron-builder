---
title: "Package Managers and Monorepos"
---

electron-builder works with npm, pnpm, Yarn and bun. It asks the package manager which production dependencies the app has, and packs only those.

## Package Manager Detection

electron-builder looks in the project directory (the current directory or `--projectDir`), then in the [app directory](./contents.md), and uses the first match:

1. the `packageManager` field of `package.json`, such as `"packageManager": "pnpm@12.30.1"`,
2. the lockfile, if the directory has the lockfile of exactly one package manager.

Without a match, it uses the package manager that started it (`pnpm run dist`, `yarn dist`), or else npm. It then finds the workspace root and reads the field and the lockfile there.

The log shows the result:

```text
• detected workspace root for project using lock file  pm=pnpm resolved=/repo projectDir=/repo/apps/desktop
• searching for node modules  pm=pnpm searchDir=/repo/apps/desktop
```

To pin the package manager, set `packageManager` in the `package.json` of the project directory and, in a monorepo, of the workspace root. Delete lockfiles of other package managers.

:::warning[pnpm workspaces]
In a workspace package there is usually neither a lockfile nor a `packageManager` field. Started with `npx` there, electron-builder assumes npm, does not find the workspace root, and fails on the first linked workspace package with `Cannot copy file … outside the package`. Start it from a script with `pnpm run`, with `pnpm exec electron-builder`, or pin the package manager as above.
:::

## Monorepos

Run electron-builder in the package of the Electron app, not in the workspace root. That package holds the build configuration and gets the output directory:

```text
repo/
├── package.json            workspace root, with the lockfile
├── apps/desktop/           the Electron app: run electron-builder here
│   └── package.json        dependencies, electron, build configuration
└── packages/shared/        a workspace package that the app uses
    └── package.json
```

From the root, use `--projectDir apps/desktop` or your package manager's workspace command, such as `pnpm --filter desktop run dist`.

### Dependencies of the App

- **List every package that the app loads at run time in the app's own `dependencies`**, including workspace packages (`"@acme/shared": "workspace:*"`, or `"*"` with npm and Yarn 1). A package listed only in the workspace root works in development because it is hoisted, but is missing from the packaged app.
- A workspace package lists its own `dependencies`; they are packed with it. Build it before you run electron-builder: it is packed as it is on disk.
- `devDependencies` are never packed. An app without `dependencies` gets no `node_modules`.
- A dependency that is not installed fails the build with `The following production dependencies could not be resolved`, see [`allowMissingDependencies`](./migration/v27-build-changes.md#allowmissingdependencies-now-fails-the-build).

To check the result, list the archive with `npx @electron/asar list <resources directory>/app.asar`. Files that are linked from outside the workspace are [refused](./contents.md#linked-files-must-resolve-inside-the-workspace).

### Electron Version

electron-builder reads the version from `node_modules/electron` in the project directory. npm, Yarn and pnpm with `nodeLinker: hoisted` usually install Electron in the workspace root instead. A version range then fails the build:

```text
Cannot compute electron version from installed node modules - version ("^42.4.0") is not fixed in project.
```

Pin the exact version in the app's `package.json`:

```json
{
  "devDependencies": {
    "electron": "42.4.0"
  }
}
```

Alternatively, set `electronVersion` in the build configuration, and change it with every Electron update.

### `install-app-deps`

Run `electron-builder install-app-deps` in the app's package too, for example from its `postinstall` script. The command takes only `--platform` and `--arch`. It has no `--config` option: options such as `nativeModules`, `electronVersion` and `directories.app` apply only if they are in a configuration that electron-builder finds by itself.

## Yarn and bun

- **Yarn 2 and later:** electron-builder needs a `node_modules` directory and does not support Plug'n'Play, Yarn's default. Set [`nodeLinker: node-modules`](https://yarnpkg.com/configuration/yarnrc#nodeLinker) in `.yarnrc.yml`.
- **bun:** electron-builder reads the dependencies from `node_modules`, so run `bun install` first.

## Packages with Per-Platform Binaries {#per-platform-binaries}

Packages such as `sharp` and `esbuild` keep their binaries in one optional package per platform, for example `@img/sharp-win32-x64`. Package managers install only the one for your machine. When you build for another platform or architecture, electron-builder leaves out the package of your machine and cannot add the missing one. The build succeeds, but the app fails to load the module. Look for this log line:

```text
• excluded platform-incompatible dependencies (package.json `cpu`/`os` does not match the target arch/platform)  dependencies=["@img/sharp-linux-x64@0.35.6"]
```

Install the packages for the target before you build. These examples prepare Windows builds for x64 and arm64:

| Package manager | How |
|---|---|
| npm | [`npm install --os=win32 --cpu=x64`](https://docs.npmjs.com/cli/using-npm/config#cpu), build x64, then repeat both for `arm64` |
| pnpm | [`supportedArchitectures`](https://pnpm.io/settings#supportedarchitectures) in `pnpm-workspace.yaml` (below), then `pnpm install` |
| Yarn 2 and later | [`supportedArchitectures`](https://yarnpkg.com/configuration/yarnrc#supportedArchitectures) in `.yarnrc.yml` (below), then `yarn install` |
| Yarn 1 | delete `node_modules`, then `yarn install --ignore-platform` (installs all platforms) |
| bun | [`bun install --os=win32 --cpu=x64 --cpu=arm64`](https://bun.com/docs/pm/cli/install) |

```yaml
supportedArchitectures:
  os: [current, win32]
  cpu: [current, x64, arm64]
```

electron-builder packs only the packages that match each target. The exception is a universal macOS app, which gets all installed ones: install `darwin` for both `x64` and `arm64`, and no other platform.

:::note[npm keeps one platform at a time]
Each `npm install` with `--os` and `--cpu` removes the packages of the other platforms, also those that development tools such as esbuild need on your machine. Bundle the app first, then install for the target, then run electron-builder. npm cannot prepare a universal macOS app this way.
:::

A native module that is compiled or downloaded at install time has no such packages. See [Native Modules and Architecture](./architecture.md#native-modules-and-architecture). A `.node` file for the wrong platform fails the build, see [Native binaries are verified](./migration/v27-build-changes.md#native-binaries-are-verified-against-the-target).

## Apps Built with a Bundler {#bundled-apps}

Vite, webpack and esbuild copy the packages that your code imports into the bundle. Whatever is also in `dependencies` is packed a second time in `node_modules`, even if `files` names only the bundle.

| Package | Where |
|---|---|
| Included in the bundle | `devDependencies` |
| Marked as external: native modules, packages that load files of their own | `dependencies` |
| `electron`, the bundler and other build tools | `devDependencies` |

To keep a bundled package in `dependencies`, for example for license reports, exclude it with [`ignoredProductionDependencies`](./migration/v27-build-changes.md#redundant-production-dependencies-are-excluded-not-rejected).

Point `main` in `package.json` at the bundle and pack only its directory:

```yaml
fileOptions:
  files:
    - out/**
    - package.json
```

Do not write the bundle to `dist`, Vite's default: it is also electron-builder's output directory, which is never packed, so the build fails with `Application entry file … was not found in this archive`. Use another directory for the bundle, or change `directories.output`.
