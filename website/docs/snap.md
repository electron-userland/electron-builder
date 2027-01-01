The top-level [`snapcraft`](#configuration) key is the recommended way to configure [Snap](https://snapcraft.io) builds. It requires an explicit `base` field and separates per-core options cleanly.

**Without a `snapcraft` key, electron-builder builds a `core20` snap**, not a core24 one. For a new app, set `base: core24` as shown below.

The flat `snap` config key was **removed in v27** — use `snapcraft` instead. `electron-builder migrate-schema` converts an old `snap` config to `snapcraft` automatically. See [Migrating from `snap` to `snapcraft`](#migrating-from-snap-to-snapcraft) if you are upgrading.

---

## Core 24 (Recommended)

`core24` targets Ubuntu 24.04 Noble and requires **Electron 25.0.0+** (28.0.0+ recommended). It uses snapcraft v8 (craft-application framework) and brings first-class Wayland, the GNOME extension, and Launchpad remote builds for multi-arch CI.

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "confinement": "strict"
    }
  }
}
```

Building Snap packages requires a Linux environment (or [Docker](features/multi-platform-build.md#docker)).

### Build Environments

Choose one build environment. They are mutually exclusive.

| Option | Platform | Recommended for |
|---|---|---|
| `useLXD: true` | Linux | Linux CI where nested virtualisation is unavailable |
| `useMultipass: true` | macOS / Windows / Linux | Local development |
| `useDestructiveMode: true` | Linux only | Docker CI containers without any virtualisation |
| `remoteBuild.enabled: true` | Any | Multi-arch CI (amd64, arm64, armhf) via Launchpad |

If none is set and you are on Linux, snapcraft's own default (Multipass) is used. On non-Linux platforms you must choose `useMultipass` or `remoteBuild`.

#### LXD

Container-based isolation. Preferred on most Linux CI systems because it does not require nested virtualisation (unlike Multipass).

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "useLXD": true
    }
  }
}
```

LXD must be installed and the build user must be in the `lxd` group:

```sh
sudo snap install lxd
sudo usermod -aG lxd $USER
lxd init --minimal
```

#### Multipass

VM-based isolation. The default choice for local development on macOS and Windows.

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "useMultipass": true
    }
  }
}
```

#### Destructive Mode

Builds directly on the host without any VM or container (`snapcraft --destructive-mode`).

:::warning
**Not recommended for production builds.** Destructive mode pollutes the host environment — any library present on the host at build time can end up in the snap, making builds difficult to reproduce. Prefer `useLXD` or `useMultipass` for clean builds.
:::

Valid reason(s) to use this mode:

- CI test suites where the environment is already fully controlled.

The `gnome` extension is **incompatible** with destructive mode. electron-builder automatically clears `extensions` when `useDestructiveMode` is set; explicitly including `"gnome"` alongside it will throw an error.

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "useDestructiveMode": true,
      "extensions": []
    }
  }
}
```

#### Remote Build on Launchpad

Builds on [Canonical's Launchpad](https://launchpad.net/) infrastructure. Works from any platform and supports building for multiple architectures simultaneously (`amd64`, `arm64`, `armhf`).

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "remoteBuild": {
        "enabled": true,
        "buildFor": ["amd64", "arm64"],
        "acceptPublicUpload": true
      }
    }
  }
}
```

:::note
Unless `privateProject` is set, your source code is uploaded to a **public** Launchpad repository. Set `acceptPublicUpload: true` to suppress the interactive consent prompt in CI.
:::

##### Authentication

Remote builds and [Snap Store publishing](#publishing-to-the-snap-store) authenticate to the Snap Store only with the credential sources `snapcraft.allowedCredentials` lists:

| Source | Credential |
|---|---|
| `cscLink` | `snapcraft.cscLink` — base64-encoded credentials or a file path in the build config. |
| `SNAP_CSC_LINK` | The `SNAP_CSC_LINK` environment variable, same format (CI-recommended). |
| `SNAPCRAFT_STORE_CREDENTIALS` | The `SNAPCRAFT_STORE_CREDENTIALS` environment variable — plain-text macaroon, passed to snapcraft as is. |
| `snapcraftLogin` | The `snapcraft login` session of the build machine. A remote build checks it with `snapcraft whoami`. |

```json
{
  "snapcraft": {
    "base": "core24",
    "allowedCredentials": ["SNAP_CSC_LINK"]
  }
}
```

electron-builder uses the first listed credential that is set, in the order of the table, and the `snapcraft login` session only when `snapcraftLogin` is listed and no listed credential is set. The remote build or the upload fails with an `InvalidConfigurationError` that names the sources and links to the [migration notes](./migration/v27-build-changes.md#snap-store-credentials) when `snapcraft.allowedCredentials` is not set, when a credential is set whose source it does not list, and when none of the listed sources is available. A later configuration layer (an `extends` child, or the configuration passed to `build()` or with `-c`) replaces the list of an earlier one. A local build needs no credentials and no list; it passes a listed `snapcraft.cscLink` or `SNAP_CSC_LINK` to snapcraft.

`snapcraft remote-build` itself also needs a login to Launchpad with your Launchpad account; see Snapcraft's [Build a snap remotely](https://documentation.ubuntu.com/snapcraft/stable/how-to/crafting/build-snap-remotely/).

Credentials are injected **only into the spawned `snapcraft` subprocess** environment and are never exposed through `process.env`.

This follows the same pattern as `WIN_CSC_LINK` / `CSC_LINK` for [code signing](./features/code-signing/code-signing.md).

##### CI Setup

Generate credentials once and store as a CI secret:

```sh
# Run locally — output is your CI secret value
snapcraft export-login - | base64 -w0
```

Then list `SNAP_CSC_LINK` in `snapcraft.allowedCredentials` (see [Authentication](#authentication)) and set it in your CI environment:

```yaml
# GitHub Actions
- name: Build and publish snap
  env:
    SNAP_CSC_LINK: ${{ secrets.SNAP_CSC_LINK }}
  run: npx electron-builder --linux snap
```

:::warning[Classic Confinement]
Snap Store requires manual review and approval for `classic` confinement. Electron apps typically use `strict` with appropriate interface plugs.
:::

To reference credentials file directly via the config (useful for monorepos where the credential is managed per-project):

```json
{
  "snapcraft": {
    "base": "core24",
    "cscLink": "file://...",
    "core24": {
      "remoteBuild": {
        "enabled": true
      }
    }
  }
}
```

---

### GNOME Extension

By default, core24 builds apply the `gnome` extension, which:

- Pulls in the `gnome-46-2404` platform content snap (GTK3, GLib, etc.)
- Adds `gtk-3-themes`, `icon-themes`, `sound-themes` content snaps
- Adds the `gpu-2404` GPU support content snap
- Injects layout, environment variables, and plugs required by Electron on Ubuntu 24.04

You normally do not need to configure `extensions` at all. To opt out:

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "extensions": []
    }
  }
}
```

When `extensions` is empty, electron-builder falls back to the standard Electron plug set and you are responsible for layout and content snap declarations.

:::tip[Minimal Plugs]
Start with only the plugs you actually need. Unnecessary plugs may slow Snap Store review. At minimum, `browser-support`, `network`, `desktop`, and `desktop-legacy` are needed for most Electron apps.
:::

### Plugs

When `plugs` is unset, core24 declares `browser-support`. Without the `gnome` extension it also declares the app-level desktop plugs (`desktop`, `x11`, `wayland`, `home`, `network`, `audio-playback`, …) and, outside destructive mode, the content-snap plugs the extension would otherwise provide (`gnome-46-2404`, `gtk-3-themes`, `icon-themes`, `sound-themes`, `gpu-2404`). Include `"default"` to add plugs to the full default set (the app-level desktop plugs are always part of it); without `"default"`, your list replaces the defaults:

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "plugs": ["default", "camera", { "home": { "read": "all" } }]
    }
  }
}
```

Entries are deduplicated by plug name, and a descriptor object named like a default plug overrides that plug's attributes. A `null` descriptor resets a default plug named like its interface (`browser-support`) to the snapd defaults, and removes a default content-snap plug (`gtk-3-themes`, `icon-themes`, `sound-themes`, `gnome-46-2404`, `gpu-2404`) from the snap — for example `["default", { "sound-themes": null }]`. The default `layout` binds into `gnome-46-2404` and `gpu-2404`, so set `layout` as well if you remove either of those.

`browser-support` is requested **without** `allow-sandbox`, so the app is launched with `--no-sandbox` and `chrome-sandbox` is left out of the snap; the snap confinement isolates the app. The Snap Store reserves `allow-sandbox` for vetted publishers and rejects other uploads that request it — electron-builder warns if you configure it.

---

### Wayland

core24 always allows native Wayland. The snap runs with `--ozone-platform=wayland` on compositors that support it and falls back to XWayland otherwise.

To force X11-only mode, set `forceX11: true`:

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "forceX11": true
    }
  }
}
```

---

### Stage Packages

The default stage packages are `["libnspr4", "libnss3", "libxss1", "libappindicator3-1", "libsecret-1-0"]`.

Use the `"default"` keyword to extend the defaults rather than replace them:

```json
{
  "snapcraft": {
    "base": "core24",
    "core24": {
      "stagePackages": ["default", "libv4l-0"]
    }
  }
}
```

---

## Core 22

`core22` targets Ubuntu 22.04 Jammy and is supported via the legacy `SnapCoreLegacy` implementation. (As of v27, `core24` is also stable — prefer it for new apps.)

```json
{
  "snapcraft": {
    "base": "core22",
    "core22": {
      "summary": "My Electron app",
      "confinement": "strict",
      "stagePackages": ["default"]
    }
  }
}
```

Key differences from core24:

- **`allowNativeWayland` defaults to `false`** — Wayland is disabled by default for older Electron compatibility. Set to `true` to enable. (The legacy interface uses `allowNativeWayland`; core24 uses `forceX11`.)
- **No extensions** — no GNOME extension support; uses the `desktop-gtk2` part instead.
- **`useTemplateApp`** — when `stagePackages` is not customised, electron-builder uses a pre-built Electron snap template for faster assembly (x64 and armv7l only).
- **Template builds skip `snapcraft`** — the image is packed directly with the `mksquashfs` from the [`toolsets.appimage`](./toolsets.md) bundle (non-template builds run the `snapcraft` CLI). `compression: "lzo"` needs a toolset other than the legacy `"0.0.0"`, whose `mksquashfs` supports only `gzip` and `xz`.

---

## Core 20

`core20` targets Ubuntu 20.04 Focal.

```json
{
  "snapcraft": {
    "base": "core20",
    "core20": {
      "summary": "My Electron app",
      "confinement": "strict"
    }
  }
}
```

Behaviour is identical to core22 above. Use core22 unless the Snap Store requires core20.

---

## Core 18

`core18` targets Ubuntu 18.04 Bionic. Use only if your store listing requires it.

```json
{
  "snapcraft": {
    "base": "core18",
    "core18": {
      "summary": "My Electron app",
      "confinement": "strict"
    }
  }
}
```

---

## Custom Pass-Through

Set `base: "custom"` to pass a `snapcraft.yaml` file (or an inline object) through to snapcraft verbatim. electron-builder performs no injection — no plugs, extensions, organize mappings, or desktop entries are added.

```json
{
  "snapcraft": {
    "base": "custom",
    "custom": {
      "yaml": "build/snapcraft.yaml"
    }
  }
}
```

The `yaml` path is resolved relative to the build resources directory (`build/` by default). You can also supply the YAML content inline as an object in the config.

---

## Migrating from `snap` to `snapcraft`

:::tip[Automated]
`electron-builder migrate-schema` performs this restructuring for you. If the old config has no `base`, it assumes `core20` and warns so you can confirm. When `snapcraft` is also set, it removes `snap` without merging it, because v26 built from `snapcraft` and ignored `snap`. See [v27 Breaking Changes → snap → snapcraft](./migration/v27-config-changes.md#snap-snapcraft).
:::

The removed `snap` key is equivalent to using `snapcraft` with a per-core options object. The `base` field moves to the top level of `snapcraft`, and so do `artifactName` and `publish`; all other fields move inside the corresponding core key.

```jsonc
// Before — deprecated snap key
{
  "snap": {
    "base": "core22",
    "summary": "My app",
    "confinement": "strict",
    "stagePackages": ["default", "libfoo"]
  }
}

// After — snapcraft key (recommended)
{
  "snapcraft": {
    "base": "core22",
    "core22": {
      "summary": "My app",
      "confinement": "strict",
      "stagePackages": ["default", "libfoo"]
    }
  }
}
```

For `core22` and older, place the per-core options inside the base-named sub-key (e.g. `core22`). Omit `base` from the inner object: it is set at `snapcraft.base`. Put `artifactName` and `publish` on `snapcraft` itself as well: the snap target does not read them under the base key.

The `appPartStage` option controls which files are included from the main app part:

```yaml
snapcraft:
  base: core22
  core22:
    appPartStage:
      - -usr/share/doc
      - -usr/share/man
```

## Publishing to the Snap Store

1. Create an account at [snapcraft.io](https://snapcraft.io/account), register your snap name, and install the `snapcraft` CLI — see [Publishing to the Snap Store](https://snapcraft.io/docs/releasing-your-app)
2. Configure publishing in your electron-builder config:

```yaml
publish:
  provider: snapStore
  repo: myapp       # your registered snap name
  channels:
    - stable
```

3. Build and publish: `electron-builder --linux snap --publish always`

`snapcraft upload` authenticates with the sources `snapcraft.allowedCredentials` lists, as [Authentication](#authentication) describes: `snapcraft.cscLink`, else `SNAP_CSC_LINK`, else `SNAPCRAFT_STORE_CREDENTIALS`, else, with `snapcraftLogin` listed, the `snapcraft login` session of the build machine. Without the list, or without an available listed source, publishing fails with an `InvalidConfigurationError`. To create the credentials, see [CI Setup](#ci-setup).

### Channel Strategy

| Channel | Purpose |
|---|---|
| `edge` | Latest development builds (auto-published from CI) |
| `beta` | Beta testing builds |
| `candidate` | Release candidates |
| `stable` | Production releases |

## Local Testing

Install a locally built snap without the Snap Store:

```bash
sudo snap install --dangerous dist/myapp_1.0.0_amd64.snap
```

Run and check logs:

```bash
myapp
journalctl --user -xe | grep myapp
```

To uninstall: `sudo snap remove myapp`

## Debugging

Enable verbose electron-builder output:

```bash
DEBUG=electron-builder electron-builder --linux snap
```

For snap runtime issues, check confinement denials:

```bash
snap run --shell myapp
# Inside the snap shell, test what's accessible
```

## Configuration

### `snapcraft` (new)

  {!./app-builder-lib.Interface.SnapcraftOptions.md!}

### `SnapOptions24` (core24)

  {!./app-builder-lib.Interface.SnapOptions24.md!}

### `RemoteBuildOptions`

  {!./app-builder-lib.Interface.RemoteBuildOptions.md!}

### `SnapOptionsCustom`

  {!./app-builder-lib.Interface.SnapOptionsCustom.md!}

### `SnapOptionsLegacy` (core18 / core20 / core22)

  {!./app-builder-lib.Interface.SnapOptionsLegacy.md!}
