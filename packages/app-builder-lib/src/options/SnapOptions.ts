import type { SnapStoreCredentialType } from "electron-publish"
import { TargetSpecificOptions } from "../core.js"
import { SnapcraftYAML } from "../targets/linux/snap/snapcraft.js"
import { CommonLinuxOptions } from "./linuxOptions.js"

/**
 * New-style snap configuration. Use this via the `snapcraft` key in your build config.
 * Selects the snapcraft core version and its per-core options.
 */
export interface SnapcraftOptions extends TargetSpecificOptions {
  /**
   * The snap base to use as the execution environment. Determines which set of per-core options
   * (`core18`, `core20`, `core22`, `core24`, `custom`) is active.
   *
   * Only one core may be selected per build target.
   */
  readonly base: "core18" | "core20" | "core22" | "core24" | "custom"

  /**
   * Snapcraft Store credentials — base64-encoded credentials string or file path.
   * Accepts the same formats as `WIN_CSC_LINK` / `CSC_LINK`: base64 data,
   * absolute/relative/`~/` file paths, and `file://` URIs.
   * Relative paths are resolved against the build resources directory.
   *
   * Used only when `allowedCredentials` lists `cscLink`. Injected as `SNAPCRAFT_STORE_CREDENTIALS` into the snapcraft
   * subprocess (core24 builds, remote builds and `snapcraft upload`).
   * Not applied for `base: "custom"` — inject credentials manually via environment variables.
   *
   * The `SNAP_CSC_LINK` environment variable is the CI-friendly alternative.
   * Generate with: `snapcraft export-login - | base64 -w0`
   */
  readonly cscLink?: string

  /**
   * The Snap Store credential sources that publishing to the Snap Store (`snapcraft upload`) and a snap remote build
   * (`snapcraft remote-build`) may authenticate with, e.g. `["SNAP_CSC_LINK"]` for the `SNAP_CSC_LINK` environment variable:
   * - `cscLink`: `snapcraft.cscLink`
   * - `SNAP_CSC_LINK`: the `SNAP_CSC_LINK` environment variable
   * - `SNAPCRAFT_STORE_CREDENTIALS`: the `SNAPCRAFT_STORE_CREDENTIALS` environment variable, passed to snapcraft as is
   * - `snapcraftLogin`: the `snapcraft login` session of the build machine, used when no listed credential is set (a remote
   *   build checks it with `snapcraft whoami`)
   *
   * Required to publish to the Snap Store or to build remotely: when it is not set, or a credential is set whose source it does
   * not list, the build fails. The first listed credential that is set is used, in the order above. A local build needs no
   * credentials and gets only a listed `cscLink` or `SNAP_CSC_LINK`. A later configuration layer (`extends` child,
   * programmatic or `-c` configuration) replaces the list of an earlier one.
   *
   * See [Authentication](https://www.electron.build/docs/snap#authentication).
   */
  readonly allowedCredentials?: Array<SnapStoreCredentialType> | null

  /**
   * Configuration for a core18 build. Only active when `base` is `"core18"`.
   */
  readonly core18?: SnapOptionsLegacy | null
  /**
   * Configuration for a core20 build. Only active when `base` is `"core20"`.
   */
  readonly core20?: SnapOptionsLegacy | null
  /**
   * Configuration for a core22 build. Only active when `base` is `"core22"`.
   */
  readonly core22?: SnapOptionsLegacy | null

  /**
   * Options for building a core24 snap. Uses the snapcraft CLI directly.
   * Inherits desktop-entry fields from `CommonLinuxOptions` and publish config from `TargetSpecificOptions`.
   */
  readonly core24?: SnapOptions24 | null
  /**
   * Pass-through custom snap configuration. electron-builder will read the
   * snapcraft.yaml at `yamlPath` and use it verbatim — no plugs, extensions,
   * organize mappings, or desktop files are injected.
   */
  readonly custom?: SnapOptionsCustom | null
}

export interface SnapOptionsCustom {
  /**
   * Supports 2 routes:
   * - Path to an existing `snapcraft.yaml` file, relative to `buildResourcesDir`. electron-builder reads the file and passes it through without modification.
   * - A `SnapcraftYAML` object directly in the configuration. electron-builder uses the object to generate a `snapcraft.yaml` file, which is then passed through without modification.
   */
  readonly yaml?: string | SnapcraftYAML | null
}

export interface SnapOptionsLegacy extends CommonLinuxOptions, TargetSpecificOptions {
  /**
   * Whether to use the pre-built Electron snap template for faster builds.
   * When `true`, electron-builder delegates snap assembly to the upstream Electron snap
   * template rather than running a full snapcraft build, significantly reducing build time.
   * Defaults to `true` when `stagePackages` is not customised.
   * Only applicable to x64 and armv7l builds.
   */
  readonly useTemplateApp?: boolean

  /**
   * The type of [snap confinement](https://snapcraft.io/docs/snap-confinement).
   * - `strict` — recommended; the snap runs in a fully isolated sandbox.
   * - `devmode` — sandbox violations are logged but not enforced; for development only.
   * - `classic` — no confinement; equivalent to a traditionally packaged application.
   *   Requires Snap Store approval before publishing.
   * @default strict
   */
  readonly confinement?: "devmode" | "strict" | "classic" | null

  /**
   * Environment variables injected into the snap's runtime environment (the app's `environment` in the snap YAML).
   * Merged over the electron-builder defaults `PATH` (the snap's `bin`/`sbin` directories, then `$PATH`) and
   * `SNAP_DESKTOP_RUNTIME` (`$SNAP/gnome-platform`); user-supplied values take precedence.
   * `DISABLE_WAYLAND=1` is always added when native Wayland is disabled (see `allowNativeWayland`).
   *
   * The snap's library path goes into the snap YAML as `ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH`, not `LD_LIBRARY_PATH`
   * (snapd expands it as usual), and the snap's `command.sh` launcher exports it as `LD_LIBRARY_PATH` without empty
   * entries, such as the one an unset `$SNAP_LIBRARY_PATH` or `$LD_LIBRARY_PATH` reference leaves.
   * By default the library path is `$SNAP_LIBRARY_PATH`, the snap's library directories, the caller's `$LD_LIBRARY_PATH`,
   * then the snap's library directories again.
   * Setting `LD_LIBRARY_PATH` here replaces that default library path, so include every directory the app needs.
   *
   * Ignored with `confinement: "classic"`, where no environment is written and the launcher does not set `LD_LIBRARY_PATH`.
   */
  readonly environment?: { [key: string]: string } | null

  /**
   * A short summary of the snap (max 78 characters).
   * Defaults to [productName](https://www.electron.build/docs/configuration#productname).
   */
  readonly summary?: string | null

  /**
   * The quality grade of the snap.
   * - `stable` — suitable for all channels, including `stable` and `candidate`.
   * - `devel` — development snapshot; cannot be promoted to `stable` or `candidate`.
   * @default stable
   */
  readonly grade?: "devel" | "stable" | null

  /**
   * [Snapd features](https://snapcraft.io/docs/snapcraft-yaml-reference#assumes) that must
   * be present on the host before the snap can be installed.
   */
  readonly assumes?: Array<string> | string | null

  /**
   * Debian packages required at **build** time (installed inside the build environment).
   */
  readonly buildPackages?: Array<string> | null

  /**
   * Ubuntu packages to **stage** alongside the app (equivalent to `depends` for deb).
   * Defaults to `["libnspr4", "libnss3", "libxss1", "libappindicator3-1", "libsecret-1-0"]`.
   *
   * Use the `"default"` keyword to extend the default list:
   * `["default", "my-extra-lib"]` appends `my-extra-lib` to the defaults.
   */
  readonly stagePackages?: Array<string> | null

  /**
   * Directory containing [snap hooks](https://snapcraft.io/docs/supported-snap-hooks), relative to
   * the build resources directory (`build/`).
   * @default build/snap-hooks
   */
  readonly hooks?: string | null

  /**
   * [Plugs](https://snapcraft.io/docs/reference/interfaces) (consumed interfaces) to declare
   * for the app entry point.
   * Defaults to `["desktop", "desktop-legacy", "home", "x11", "wayland", "unity7",
   * "browser-support", "network", "gsettings", "audio-playback", "pulseaudio", "opengl"]`.
   *
   * Use `"default"` in the list to keep the defaults and append extras:
   * `["default", "camera"]` adds `camera` to the standard set.
   *
   * To configure plug attributes, use a descriptor object:
   * ```json
   * [
   *   { "browser-sandbox": { "interface": "browser-support", "allow-sandbox": true } },
   *   "another-simple-plug-name"
   * ]
   * ```
   * Note that the Snap Store reserves `allow-sandbox` (which keeps Chromium's internal sandbox) for
   * vetted publishers and rejects other uploads that request it; electron-builder warns when it is set.
   */
  readonly plugs?: Array<string | PlugDescriptor> | PlugDescriptor | null

  /**
   * [Slots](https://snapcraft.io/docs/reference/interfaces) (provided interfaces) to declare
   * for the app.
   *
   * To expose an MPRIS player under the Chromium bus name (required for strict confinement):
   * ```json
   * [{ "mpris": { "name": "chromium" } }]
   * ```
   * Chromium [hard-codes](https://source.chromium.org/chromium/chromium/src/+/master:components/system_media_controls/linux/system_media_controls_linux.cc;l=51;bpv=0;bpt=1)
   * the bus name `chromium`, so the slot name must match for snapd to
   * [allow it](https://forum.snapcraft.io/t/unable-to-use-mpris-interface/15360/7).
   */
  readonly slots?: Array<string | SlotDescriptor> | SlotDescriptor | null

  /**
   * Names of snapcraft parts that must be built before the app part.
   * Defaults to `["desktop-gtk2"]`.
   *
   * Use `"default"` to keep the default and add extras:
   * `["default", "my-helper-part"]`.
   */
  readonly after?: Array<string> | null

  /**
   * Whether the snap should automatically start on login.
   * @default false
   */
  readonly autoStart?: boolean

  /**
   * [Snap layouts](https://snapcraft.io/docs/snap-layouts) — bind-mount or symlink host paths
   * into the snap's namespace, making libraries or config at `/usr`, `/var`, `/etc`, etc.
   * accessible inside the confined environment.
   */
  readonly layout?: { [key: string]: { [key: string]: string } } | null

  /**
   * Filesets controlling which files from the app part are staged into the snap.
   * Supports individual files, directories, globs, globstars, and exclusions (prefix `!`).
   * See [Snapcraft filesets](https://snapcraft.io/docs/snapcraft-filesets).
   * When not set, the snap template's default stage list is used for legacy bases (core18/core20/core22).
   */
  readonly appPartStage?: Array<string> | null

  /**
   * Display title for the snap (may contain uppercase letters and spaces).
   * Defaults to `productName`.
   * See [snap format](https://snapcraft.io/docs/the-snap-format).
   */
  readonly title?: string | null

  /**
   * Compression algorithm for the snap SquashFS image.
   * - `xz` — smaller file, slower decompression (good for distribution).
   * - `lzo` — larger file, faster decompression (good for development iteration).
   * Omit to use snapcraft's default (`xz`).
   *
   * When not set, `linux.compression` is mapped automatically:
   * `"store"` → `"lzo"`, `"maximum"` → `"xz"`, `"normal"` → snapcraft default.
   * Explicitly setting this field always overrides the mapped value.
   *
   * Template app builds (`useTemplateApp`) pack the image with the `mksquashfs` from the `toolsets.appimage` bundle. `lzo` requires a toolset other than the legacy `"0.0.0"`, whose `mksquashfs` supports only `gzip` and `xz`.
   */
  readonly compression?: "xz" | "lzo" | null

  /**
   * Allow the snap to run with native Wayland support (`--ozone-platform=wayland`).
   * Defaults to `false` for Electron < 38 (legacy behaviour); `true` for Electron ≥ 38.
   * Set explicitly to override the version-based default.
   */
  readonly allowNativeWayland?: boolean | null
}

/**
 * Configuration for a remote snap build on [Launchpad](https://launchpad.net/).
 * Remote builds run on Canonical's infrastructure without requiring native hardware or nested virtualisation.
 *
 * A single remote build can target one or more architectures. Set `buildFor` to a string for one
 * arch, or to an array (e.g. `["amd64", "arm64"]`) to build several architectures in a single
 * `snapcraft remote-build` job on Launchpad that emits a separate snap artifact per arch.
 * Alternatively, the top-level `arch` option (e.g. `arch: ["x64", "arm64"]`) spawns a separate
 * remote-build job per architecture — do not combine that with a `buildFor` array (mutually exclusive).
 *
 * Authentication uses only the credential sources `snapcraft.allowedCredentials` lists (`cscLink`, `SNAP_CSC_LINK`,
 * `SNAPCRAFT_STORE_CREDENTIALS`, `snapcraftLogin`): the first listed credential that is set, in this order, else the
 * `snapcraft login` session when `snapcraftLogin` is listed:
 * 1. `cscLink` config field — base64-encoded credentials or a file path
 * 2. `SNAP_CSC_LINK` environment variable — same format as `cscLink`
 *    (CI-recommended; follows the same pattern as `WIN_CSC_LINK` for Windows code signing)
 * 3. `SNAPCRAFT_STORE_CREDENTIALS` environment variable (passed to snapcraft as is)
 * 4. the `snapcraft login` session of the build machine, checked with `snapcraft whoami`
 *
 * Without `snapcraft.allowedCredentials`, with a credential set whose source it does not list, or with no listed source
 * available, the build fails with an `InvalidConfigurationError`.
 *
 * **CI setup** (set once as a CI secret):
 * ```sh
 * export SNAP_CSC_LINK=$(snapcraft export-login - | base64 -w0)
 * ```
 * and set `snapcraft.allowedCredentials: ["SNAP_CSC_LINK"]`.
 * The resolved credentials are injected only into the spawned `snapcraft` subprocess
 * environment and never exposed through `process.env`.
 */
export interface RemoteBuildOptions {
  /**
   * Whether to enable remote build on Launchpad. Must be set explicitly to `true` to opt in.
   */
  enabled: boolean

  /**
   * Your Launchpad username. Used to select the correct Launchpad account when more than
   * one set of credentials is available.
   */
  launchpadUsername?: string

  /**
   * Target architecture (or architectures) for the remote build.
   *
   * - **Single string** (e.g. `"amd64"`): one Launchpad job, one output snap.
   * - **Array** (e.g. `["amd64", "arm64"]`): one Launchpad job that builds all listed
   *   architectures and downloads each resulting snap. All produced snaps are emitted as
   *   separate build artifacts.
   *
   * Using an array here is mutually exclusive with setting `arch: ["x64", "arm64"]` at the
   * electron-builder top level — the top-level `arch` option spawns a separate remote-build
   * job per architecture, which would duplicate work.
   *
   * @example "amd64"
   * @example ["amd64", "arm64"]
   */
  buildFor?: string | string[]

  /**
   * Suppress the Launchpad public-upload consent prompt by automatically accepting it.
   * Your source code will be uploaded to a **public** Launchpad repository.
   * Set to `true` in CI once you understand the implications.
   */
  acceptPublicUpload?: boolean

  /**
   * Launchpad project name to use for a **private** source upload.
   * The project must already exist and you must have write access.
   */
  privateProject?: string

  /**
   * Resume a previously interrupted remote build rather than starting a new one.
   */
  recover?: boolean

  /**
   * Maximum time in seconds to wait for the remote build to complete before aborting.
   * Passed to `snapcraft remote-build` as `--timeout <seconds>`.
   *
   * @example 1800  // 30 minutes
   */
  timeout?: number

  /**
   * Controls whether snapcraft may fall back to a different remote build strategy.
   * - `"disable-fallback"` — always use the primary strategy, fail if unavailable.
   * - `"force-fallback"` — always use the fallback strategy.
   */
  strategy?: "disable-fallback" | "force-fallback"
}

/**
 * Options for building a core24 snap. This interface does not extend the legacy
 * `SnapBaseOptions` — it uses the snapcraft CLI directly.
 *
 * Fields inherited from {@link CommonLinuxOptions} (`description`, `category`, `mimeTypes`,
 * `executableArgs`, `desktop`, `synopsis`) are automatically populated from the root `linux.*`
 * configuration. You do not need to duplicate them here; values set directly on this interface
 * take precedence over the cascaded `linux.*` values.
 */
export interface SnapOptions24 extends CommonLinuxOptions, TargetSpecificOptions {
  // ─── Build environment (mutually exclusive) ─────────────────────────────────

  /**
   * Use [LXD](https://canonical.com/lxd) as the isolated build environment.
   * Preferred over Multipass on most Linux CI systems where nested virtualisation is unavailable.
   * Mutually exclusive with `useMultipass` and `useDestructiveMode`.
   */
  readonly useLXD?: boolean | null

  /**
   * Use [Multipass](https://multipass.run/) as the isolated build environment.
   * Mutually exclusive with `useLXD` and `useDestructiveMode`.
   */
  readonly useMultipass?: boolean | null

  /**
   * Build directly on the host without an isolated VM or container (snapcraft `--destructive-mode`).
   * Equivalent to setting `SNAPCRAFT_BUILD_ENVIRONMENT=host`.
   *
   * **Not recommended for most use cases.** Destructive mode pollutes the host environment
   * and produces builds that are difficult to reproduce — any library or tool present on the
   * host at build time can silently end up in the snap. Prefer `useLXD` or `useMultipass`
   * for clean, reproducible builds; use `remoteBuild` for multi-architecture CI.
   *
   * Valid reasons to enable this option:
   * - Building inside a Docker container where nested virtualisation (LXD / Multipass) is
   *   unavailable and a remote Launchpad build is not acceptable.
   * - Running test suites in CI where the environment is already fully controlled.
   *
   * The `gnome` extension is incompatible with this mode enabled — do not include it in `extensions`.
   * @see https://snapcraft.io/docs/build-options
   */
  readonly useDestructiveMode?: boolean | null

  /**
   * Configuration for a remote build on [Launchpad](https://launchpad.net/).
   * Enables cross-architecture builds in CI without native hardware or nested virtualisation.
   * Set `remoteBuild.buildFor: ["amd64", "arm64"]` to build several architectures in one Launchpad
   * job, or the top-level `arch: ["x64", "arm64"]` option to spawn a separate job per architecture
   * (the two are mutually exclusive).
   */
  readonly remoteBuild?: RemoteBuildOptions | null

  // ─── Snapcraft extensions ────────────────────────────────────────────────────

  /**
   * [Snapcraft extensions](https://snapcraft.io/docs/snapcraft-extensions) to apply to the app.
   * Defaults to `["gnome"]` in normal builds (recommended for Electron apps on Ubuntu 24.04+).
   * Automatically set to `[]` in `useDestructiveMode` builds, where the gnome extension is
   * incompatible. Explicitly including `"gnome"` while `useDestructiveMode` is set will throw.
   * See: https://documentation.ubuntu.com/snapcraft/stable/reference/extensions/gnome-extension/
   */
  readonly extensions?: Array<string> | null

  // ─── Snap metadata ───────────────────────────────────────────────────────────

  /**
   * The type of [confinement](https://snapcraft.io/docs/snap-confinement) supported by the snap.
   * @default strict
   */
  readonly confinement?: "devmode" | "strict" | "classic" | null

  /**
   * The quality grade of the snap.
   * `devel` — not publishable to stable/candidate channels.
   * `stable` — suitable for all channels.
   * @default stable
   */
  readonly grade?: "devel" | "stable" | null

  /**
   * A short summary of the snap (max 78 characters). Defaults to `productName`.
   */
  readonly summary?: string | null

  /**
   * An optional display title (may contain uppercase letters and spaces). Defaults to `productName`.
   * See [snap format](https://snapcraft.io/docs/the-snap-format).
   */
  readonly title?: string | null

  /**
   * Compression algorithm for the snap SquashFS image.
   * - `xz` — smaller file, slower decompression (recommended for distribution).
   * - `lzo` — larger file, faster decompression (useful for development iteration).
   * Omit to use snapcraft's default (`xz`).
   *
   * When not set, `linux.compression` is mapped automatically:
   * `"store"` → `"lzo"`, `"maximum"` → `"xz"`, `"normal"` → snapcraft default.
   * Explicitly setting this field always overrides the mapped value.
   */
  readonly compression?: "xz" | "lzo" | null

  /**
   * Features that must be supported by the host snapd before the snap can be installed.
   * See [assumes](https://snapcraft.io/docs/snapcraft-yaml-reference#assumes).
   */
  readonly assumes?: Array<string> | string | null

  // ─── Build packages / stage packages ────────────────────────────────────────

  /**
   * Debian packages required at **build** time (installed inside the build environment).
   */
  readonly buildPackages?: Array<string> | null

  /**
   * Ubuntu packages to **stage** alongside the app (equivalent to `depends` for deb).
   * Defaults to `["libnspr4", "libnss3", "libxss1", "libappindicator3-1", "libsecret-1-0"]`.
   * Supports the `"default"` keyword to reference the default list:
   * `["default", "my-extra-lib"]` appends `my-extra-lib` to the defaults.
   */
  readonly stagePackages?: Array<string> | null

  /**
   * Filesets controlling which files from the app part are staged into the snap.
   * Supports glob patterns and exclusions. See [filesets](https://snapcraft.io/docs/snapcraft-filesets).
   */
  readonly appPartStage?: Array<string> | null

  /**
   * Names of other snapcraft parts that must be built before the app part.
   */
  readonly after?: Array<string> | null

  // ─── Snap interfaces ─────────────────────────────────────────────────────────

  /**
   * [Plugs](https://snapcraft.io/docs/reference/interfaces) (consumed interfaces) for the app.
   *
   * When unset, electron-builder declares its default plug set: `browser-support` (without
   * `allow-sandbox`, so the app is launched with `--no-sandbox`), plus — unless the `gnome` extension
   * supplies them — the app-level plugs `["desktop", "desktop-legacy", "home", "x11", "wayland",
   * "unity7", "network", "gsettings", "audio-playback", "pulseaudio", "opengl"]` and, for strict builds
   * that are not host/destructive-mode, the content-snap plugs `gtk-3-themes`, `icon-themes`,
   * `sound-themes`, `gnome-46-2404` and `gpu-2404`.
   *
   * Include `"default"` to add to that set instead of replacing it: the result is the full default
   * set (the app-level plugs above plus everything the build flavor declares on its own) together with
   * your other entries, deduplicated by plug name. A descriptor object named like a default plug
   * overrides that plug's attributes. A `null` descriptor resets a default plug named like its interface
   * (`browser-support`) to the snapd defaults, and removes a default content-snap plug (`gtk-3-themes`,
   * `icon-themes`, `sound-themes`, `gnome-46-2404`, `gpu-2404`) from the snap; the default `layout`
   * binds into `gnome-46-2404` and `gpu-2404`, so set `layout` too when removing those.
   * Without `"default"`, the list replaces the defaults entirely.
   * ```json
   * ["default", "camera", { "home": { "read": "all" } }]
   * ```
   *
   * Supports descriptor objects for plugs with attributes:
   * ```json
   * [{ "dot-config-app": { "interface": "personal-files", "write": ["$HOME/.config/app"] } }]
   * ```
   * The Snap Store reserves `browser-support`'s `allow-sandbox` attribute for vetted publishers and
   * rejects other uploads that request it; electron-builder warns when it is set.
   */
  readonly plugs?: Array<string | PlugDescriptor> | PlugDescriptor | null

  /**
   * [Slots](https://snapcraft.io/docs/reference/interfaces) (provided interfaces) for the app.
   * Use for MPRIS, D-Bus services, etc.
   *
   * Example — expose MPRIS under the Chromium bus name:
   * ```json
   * [{ "mpris": { "name": "chromium" } }]
   * ```
   */
  readonly slots?: Array<string | SlotDescriptor> | SlotDescriptor | null

  /**
   * [Snap layouts](https://snapcraft.io/docs/snap-layouts) — bind-mount or symlink host paths
   * into the snap's namespace. User-provided layouts always override the extension defaults.
   */
  readonly layout?: { [key: string]: { [key: string]: string } } | null

  // ─── Runtime environment ─────────────────────────────────────────────────────

  /**
   * Additional environment variables injected into the snap's runtime environment.
   * Merged with the electron-builder defaults (`TMPDIR=$XDG_RUNTIME_DIR`).
   * User-supplied values take precedence.
   */
  readonly environment?: { [key: string]: string } | null

  /**
   * Whether the app should auto-start on login (creates an autostart desktop entry).
   * @default false
   */
  readonly autoStart?: boolean

  /**
   * Set to `true` to force X11 by injecting `--ozone-platform=x11` into the snap command line.
   * When unset or `false`, no flag is injected and native Wayland is allowed.
   * Unlike the legacy `snap.allowNativeWayland`, there is no electron-version-based default here —
   * core24 always allows Wayland unless this is explicitly `true`.
   */
  readonly forceX11?: boolean | null

  // ─── Hooks ───────────────────────────────────────────────────────────────────

  /**
   * Directory containing [snap hooks](https://snapcraft.io/docs/supported-snap-hooks), relative to
   * the build resources directory.
   * @default build/snap-hooks
   */
  readonly hooks?: string | null
}

/**
 * Maps a named plug to its attribute object.
 * `null` uses snapd defaults for that interface.
 *
 * @example
 * ```json
 * { "dot-config-app": { "interface": "personal-files", "write": ["$HOME/.config/app"] } }
 * ```
 */
export interface PlugDescriptor {
  [key: string]: { [key: string]: any } | null
}

/**
 * Maps a named slot to its attribute object.
 * `null` uses snapd defaults for that interface.
 *
 * @example
 * ```json
 * { "mpris": { "name": "chromium" } }
 * ```
 */
export interface SlotDescriptor {
  [key: string]: { [key: string]: any } | null
}
