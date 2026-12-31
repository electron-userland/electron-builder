import { Arch, archFromString, copyDir, InvalidConfigurationError, log, prepareFixedNameWrite, removeNullish, toLinuxArchString } from "builder-util"
import { expandDefaultKeyword } from "builder-util/internal"

import { deepAssign, isValidKey, Nullish } from "builder-util-runtime"
import _fsExtra from "fs-extra"
import * as yaml from "js-yaml"
import * as path from "path"
import { PlugDescriptor, SlotDescriptor, SnapOptions24 } from "../../../options/SnapOptions.js"
import { SnapCore } from "./SnapTarget.js"
import { getStagingCopyLinkOptions } from "../../../util/trustedSourceRoots.js"
import { buildSnapCommandLauncherScript } from "./snapCommand.js"
import { App, Part, SnapcraftYAML } from "./snapcraft.js"
import { buildSnap, DEFAULT_STAGE_PACKAGES, SNAPCRAFT_YAML_OPTIONS } from "./snapcraftBuilder.js"
import {
  Core24PlugFlavor,
  CORE24_DEFAULT_APP_PLUGS,
  isBrowserSandboxAllowed,
  logCore24NoSandboxDefault,
  resolveCore24Plugs,
  warnAboutAllowSandboxPlugs,
  warnAboutCore24DefaultPlugsExpansion,
} from "./snapPlugs.js"
const { chmod, copy, mkdir, readdir, remove, writeFile } = _fsExtra

// Electron's setuid sandbox helper. Removed from the staged app when the snap runs with
// `--no-sandbox` (snap confinement supplies its own sandbox via the browser-support interface).
const CHROME_SANDBOX = "chrome-sandbox"
// Launcher script name used when the app command cannot be expressed inline (see resolveSnapCommand).
const SNAP_COMMAND_LAUNCHER = "command.sh"

/**
 * The `organize` of the app part: the configured mapping, plus every top-level entry of the app directory (in sorted order)
 * that it does not map yet, moved under `app/`. The `excluded` entries are left where they are.
 */
export function computeAppPartOrganize(entries: ReadonlyArray<string>, configured: Record<string, string> | Nullish, excluded: ReadonlyArray<string>): Record<string, string> {
  // Null-prototype map: entry names come from the filesystem, so a top-level file named
  // "__proto__" / "constructor" / "toString" must not read inherited keys (which would make
  // the membership check below skip it) or interact with Object.prototype on assignment.
  const organize: Record<string, string> = Object.assign(Object.create(null), configured)
  for (const entry of [...entries].sort()) {
    if (!entry || excluded.includes(entry) || organize[entry]) {
      continue
    }
    organize[entry] = `app/${entry}`
  }
  return organize
}

/** Snap build strategy for core24 — generates a native snapcraft.yaml and invokes the snapcraft CLI. */
export class SnapCore24 extends SnapCore<SnapOptions24> {
  // App-level default plugs. browser-support is intentionally absent here; resolveCore24Plugs adds it (without
  // allow-sandbox) to both the root and app plugs whenever the defaults apply.
  defaultPlugs = [...CORE24_DEFAULT_APP_PLUGS]

  // Snap file hierarchy:
  // - snap/gui/ gets automatically copied to meta/gui/ in the final snap
  // - Desktop files in meta/gui/ are used for menu integration
  readonly configRelativePath = "snap"
  readonly guiRelativePath = path.join(this.configRelativePath, "gui")

  // Computed in createDescriptor (mapSnapOptionsToSnapcraftYAML) and consumed in buildSnap.
  // getSnapCore() returns a fresh SnapCore24 per arch build, so this per-instance state is
  // never shared across builds.
  private removeChromeSandbox = false
  // Args embedded into the generated launcher script (executableArgs + forceX11/no-sandbox flags).
  private commandArgs: string[] = []

  async createDescriptor(arch: Arch): Promise<SnapcraftYAML> {
    return await this.mapSnapOptionsToSnapcraftYAML(arch)
  }

  private isHostMode(): boolean {
    return this.options.useDestructiveMode === true
  }

  /** Writes the snapcraft.yaml, stages app files, then invokes `buildSnap()` to run the actual snapcraft build. */
  async buildSnap(params: { snap: SnapcraftYAML; appOutDir: string; stageDir: string; snapArch: Arch; artifactPath: string }): Promise<string[]> {
    const { snap, appOutDir, stageDir, artifactPath } = params

    const snapDirResolved = path.resolve(stageDir, this.configRelativePath)
    const snapcraftYamlPath = path.join(snapDirResolved, "snapcraft.yaml")

    // Create snap/gui directory for desktop files and icons
    // Snapcraft will automatically copy snap/gui/ contents to meta/gui/ in the final snap
    const guiOutput = path.resolve(stageDir, this.guiRelativePath)
    await mkdir(guiOutput, { recursive: true })

    const yamlContent = yaml.dump(snap, SNAPCRAFT_YAML_OPTIONS)
    await writeFile(snapcraftYamlPath, yamlContent, "utf8")
    log.debug(snap, "generated snapcraft.yaml")

    // Copy icon to snap/gui/ directory
    // Snapcraft will automatically copy this to meta/gui/ in the final snap
    const desktopExtraProps: Record<string, string> = {}
    const icon = this.helper.maxIconPath
    if (icon) {
      const iconFileName = `${snap.name}${path.extname(icon)}`
      await copy(icon, path.join(guiOutput, iconFileName))
      // Icon path will be available at ${SNAP}/meta/gui/<icon-file> after installation
      desktopExtraProps.Icon = `\${SNAP}/meta/gui/${iconFileName}`
    }

    // Create desktop file in snap/gui/ directory
    // Snapcraft will automatically copy this to meta/gui/ in the final snap
    const desktopFilePath = path.join(guiOutput, `${this.helper.getDesktopFileName(snap.name)}.desktop`)
    await this.helper.writeDesktopEntry(this.options, snap.name + " %U", desktopFilePath, desktopExtraProps)

    // Copy app files to the project root `app` directory so `source: app`
    // in the generated `snapcraft.yaml` (which is under `snap/`) can be
    // resolved by snapcraft running in the build environment.
    const appDir = path.resolve(stageDir, "app")
    if (path.resolve(appDir) !== path.resolve(appOutDir)) {
      log.debug({ to: log.filePath(appDir), from: log.filePath(appOutDir) }, "copying app files to project root app directory")
      await copyDir(appOutDir, appDir, await getStagingCopyLinkOptions(this.packager))
    }

    // Drop the setuid chrome-sandbox helper before snapcraft stages the app — it is unusable under
    // strict confinement when launching with --no-sandbox (mirrors SnapCoreLegacy).
    if (this.removeChromeSandbox) {
      await remove(path.join(appDir, CHROME_SANDBOX))
    }

    // Write the launcher script the command always points at (see SNAP_COMMAND_LAUNCHER).
    // It lands at the snap root ($SNAP/command.sh) — it is intentionally not added to `organize`.
    const launcherPath = path.join(appDir, SNAP_COMMAND_LAUNCHER)
    // replace, never follow, a symlink at the name
    await prepareFixedNameWrite(stageDir, launcherPath, "snap command launcher")
    await writeFile(launcherPath, buildSnapCommandLauncherScript({ execName: this.packager.executableName, args: this.commandArgs }), { mode: 0o755 })
    await chmod(launcherPath, 0o755)

    // Auto-generate `organize` mapping for the app part so top-level helper
    // binaries and resources are placed under `app/` inside the snap. Update
    // the already-written `snapcraft.yaml` so the build sees the mapping.
    try {
      const appPart = snap.parts[snap.name]
      if (appPart) {
        // Skip chrome-sandbox when it was removed from the staged app dir so snapcraft doesn't fail trying to organize a
        // missing source. Never organize the launcher under app/: it must stay at the snap root ($SNAP/command.sh) to match
        // apps.<name>.command, and readdir picks it up when appOutDir === appDir.
        const excluded = this.removeChromeSandbox ? [SNAP_COMMAND_LAUNCHER, CHROME_SANDBOX] : [SNAP_COMMAND_LAUNCHER]
        const organize = computeAppPartOrganize(await readdir(appOutDir), appPart.organize, excluded)
        appPart.organize = organize

        const updatedYaml = yaml.dump(snap, SNAPCRAFT_YAML_OPTIONS)
        await writeFile(snapcraftYamlPath, updatedYaml, "utf8")
        log.debug({ organize }, "updated snapcraft.yaml with organize mapping")
      }
    } catch (e: any) {
      log.warn({ error: e.message }, "failed to generate and update organize mapping")
    }

    const buildMode = {
      useLXD: this.options.useLXD === true,
      useMultipass: this.options.useMultipass === true,
      useDestructiveMode: this.options.useDestructiveMode === true,
      remoteBuild: this.options.remoteBuild || undefined,
    }

    if (this.packager.packagerOptions.effectiveOptionComputed != null) {
      const shouldSkip = await this.packager.packagerOptions.effectiveOptionComputed({ snap, desktopFile: desktopFilePath, ...buildMode })
      if (shouldSkip) {
        return [artifactPath]
      }
    }

    const rootOptions = this.packager.config.snapcraft
    const snaps = await buildSnap({
      snapcraftConfig: snap,
      artifactPath,
      stageDir,
      packager: this.packager,
      cscLink: rootOptions?.cscLink,
      allowedCredentials: rootOptions?.allowedCredentials,
      ...buildMode,
    })
    return snaps
  }

  /** Converts `SnapOptions24` into a fully resolved `SnapcraftYAML` descriptor for the given architecture. */
  async mapSnapOptionsToSnapcraftYAML(arch: Arch): Promise<SnapcraftYAML> {
    const appInfo = this.packager.appInfo
    const appName = this.packager.executableName.toLowerCase()
    const options = this.options

    // Default to ["gnome"] in normal builds; no extensions in host/destructive-mode (where the
    // gnome extension is incompatible). Throw if the user explicitly includes "gnome" in host mode.
    const hostMode = this.isHostMode()
    const extensionsList: string[] = options.extensions != null ? [...options.extensions] : hostMode ? [] : ["gnome"]
    if (hostMode && extensionsList.includes("gnome")) {
      throw new InvalidConfigurationError(
        `The "gnome" snapcraft extension is incompatible with host/destructive-mode builds.\n` +
          `In this mode snapcraft cannot resolve the extension's command-chain source ` +
          `(/usr/share/snapcraft/extensions/desktop/command-chain) and will fail.\n\n` +
          `To resolve this, choose one of:\n` +
          `  1. Remove "gnome" from snapcraft.core24.extensions (or set it to []) and add any\n` +
          `     required stage-packages manually.\n` +
          `  2. Switch to an isolated build environment by setting snapcraft.core24.useLXD: true\n` +
          `     or snapcraft.core24.useMultipass: true instead of useDestructiveMode.\n\n` +
          `See: https://documentation.ubuntu.com/snapcraft/stable/reference/extensions/gnome-extension/`
      )
    }
    const resolvedExtensions = extensionsList.length > 0 ? extensionsList : undefined
    const useGnomeExtension = extensionsList.includes("gnome")

    // Snap store review rejects classic-confinement snaps that declare plugs or layout, so skip
    // the generated defaults for classic (mirrors SnapCoreLegacy). Explicitly configured values
    // are kept, but warn that the store is likely to reject them.
    const isClassic = options.confinement === "classic"
    if (isClassic && (options.plugs != null || options.layout != null)) {
      log.warn(
        { confinement: "classic", plugs: options.plugs != null, layout: options.layout != null },
        "classic confinement does not support plugs or layout; keeping the explicitly configured values, but the snap store review is likely to reject them"
      )
    }

    // Create the app part
    const appPart: Part = {
      plugin: "dump",
      source: "app",
      "build-packages": options.buildPackages?.length ? options.buildPackages : undefined,
      "stage-packages": this.expandDefaultsInArray(options.stagePackages, DEFAULT_STAGE_PACKAGES),
      after: this.expandDefaultsInArray(options.after, []),
      stage: options.appPartStage?.length ? options.appPartStage : undefined,
    }

    // Process plugs and slots (see resolveCore24Plugs for the per-build-flavor rules).
    // The defaults request plain browser-support, never allow-sandbox: the Snap Store reserves that
    // attribute for vetted publishers. Without it the app is launched with --no-sandbox below, which is
    // what keeps Chromium from aborting in credentials.cc under strict confinement (see #9659).
    const plugFlavor: Core24PlugFlavor = isClassic ? "classic" : useGnomeExtension ? "gnome-extension" : hostMode ? "host" : "strict"
    const plugResolution = resolveCore24Plugs(options.plugs, plugFlavor, this.defaultPlugs)
    const { root: rootPlugs, app: appPlugs } = plugResolution
    warnAboutAllowSandboxPlugs(rootPlugs, "snapcraft.core24.plugs", this.packager)
    if (plugResolution.source === "merged") {
      warnAboutCore24DefaultPlugsExpansion(plugResolution.addedByDefaultExpansion, this.packager)
    }

    const { root: rootSlots, app: appSlots } = options.slots ? this.processPlugOrSlots(options.slots) : { root: undefined, app: undefined }

    // Build the effective arg list for the snap command.
    // Start with any user-supplied executableArgs, then conditionally add --no-sandbox
    // if browser-support with allow-sandbox:true is not present in the resolved plugs
    // (mirrors the same logic in SnapCoreLegacy.buildSnap). Only a user-configured plug can request
    // allow-sandbox; the generated defaults never do.
    const extraArgs: string[] = [...(this.options.executableArgs ?? [])]
    if (this.options.forceX11 === true) {
      if (!extraArgs.includes("--ozone-platform=x11")) {
        extraArgs.push("--ozone-platform=x11")
      }
    }
    const noSandbox = this.helper.isElectronVersionGreaterOrEqualThan("5.0.0") && !isBrowserSandboxAllowed(rootPlugs)
    if (noSandbox && !extraArgs.includes("--no-sandbox")) {
      extraArgs.push("--no-sandbox")
    }
    // The generated plugs request plain browser-support: log once that the app runs with --no-sandbox under snap confinement.
    if (noSandbox && plugResolution.source === "generated" && plugFlavor !== "classic") {
      logCore24NoSandboxDefault(this.packager)
    }
    // With --no-sandbox the setuid chrome-sandbox helper is unused; strip it from the snap.
    this.removeChromeSandbox = noSandbox

    // The command always points at a generated launcher script (written in buildSnap). This keeps a
    // single uniform command path and sidesteps snapd's character/word-splitting rules for the
    // command field (e.g. --ozone-platform=x11, --js-flags="...").
    this.commandArgs = extraArgs

    // Create the app configuration
    // apps.desktop would add a second entry beside the generated snap/gui file.
    const desktopBaseName = this.helper.getDesktopFileName(appName)
    const app: App = {
      command: SNAP_COMMAND_LAUNCHER,
      "command-chain": undefined, // explicitly undefined so removeNullish strips it; extensions supply their own command-chain
      plugs: appPlugs,
      slots: appSlots,
      autostart: options.autoStart ? `${desktopBaseName}.desktop` : undefined,
      extensions: resolvedExtensions,
    }

    // Icon path — build-time relative path so snapcraft can find the file in snap/gui/
    await this.helper.icons
    const iconPath = this.helper.maxIconPath != null ? `snap/gui/${appName}${path.extname(this.helper.maxIconPath)}` : undefined

    // Process hooks if configured
    const hooksConfig = options.hooks
    const hooks = hooksConfig ? await this.processHooks(hooksConfig) : undefined

    // Parts configuration - the extension automatically adds a gnome/sdk part
    // Don't manually add desktop-launch when using the extension
    const parts: Record<string, Part> = {
      [appName]: appPart,
    }

    // Note: `organize` will be generated later in `buildSnap` based on the
    // actual contents of the built app directory so helper binaries and
    // resources are automatically moved under `app/` in the snap.

    // Build the snapcraft configuration
    const snapcraft: SnapcraftYAML = {
      // Required fields
      name: appName,
      base: "core24",
      confinement: options.confinement || "strict",
      parts: parts,

      // Architecture/Platform — only needed for cross-compilation; snapcraft 8
      // defaults to host arch and snapcraft 7 rejects this field entirely.
      ...(arch !== archFromString(process.arch)
        ? {
            platforms: {
              [toLinuxArchString(arch, "snap")]: {
                "build-for": toLinuxArchString(arch, "snap"),
                "build-on": toLinuxArchString(archFromString(process.arch), "snap"),
              },
            },
          }
        : {}),

      // Metadata - with fallbacks from appInfo
      version: appInfo.version,
      summary: options.summary || appInfo.productName,
      description: this.helper.getDescription(options),
      grade: options.grade || "stable",
      title: options.title || appInfo.productName,
      icon: iconPath,

      // Build configuration
      compression: options.compression || undefined,
      assumes: this.normalizeAssumesList(options.assumes),

      // Environment
      environment: this.buildEnvironment(options),

      // Layout (see resolveLayout for the per-build-flavor rules)
      layout: this.resolveLayout(options, isClassic, hostMode, useGnomeExtension),

      // Interfaces
      plugs: rootPlugs,
      slots: rootSlots,

      // Hooks
      hooks: hooks,

      // Apps
      apps: {
        [appName]: app,
      },
    }

    return removeNullish(snapcraft)
  }

  /**
   * Resolve the snap-wide layout for the build flavor.
   *
   * An explicitly configured layout always wins — it is kept even under classic confinement
   * (with the warning logged in mapSnapOptionsToSnapcraftYAML). Otherwise:
   * - classic confinement: no layout — the snap store review rejects classic snaps that declare one
   * - GNOME extension or host/destructive mode: no layout needed
   * - default (strict, no extension): content-snap default layout
   */
  private resolveLayout(options: SnapOptions24, isClassic: boolean, hostMode: boolean, useGnomeExtension: boolean): Record<string, any> | undefined {
    if (options.layout != null) {
      return options.layout
    }
    if (isClassic || useGnomeExtension || hostMode) {
      return undefined
    }
    return this.buildDefaultLayout(options)
  }

  /**
   * Build environment variables with proper defaults
   */
  private buildEnvironment(options: SnapOptions24): Record<string, string | null> | undefined {
    const env: Record<string, string | null> = {}

    // Add default TMPDIR for Electron/Chromium apps
    if (!options.environment?.TMPDIR) {
      env.TMPDIR = "$XDG_RUNTIME_DIR"
    }

    if (options.environment) {
      deepAssign(env, options.environment)
    }

    return Object.keys(env).length > 0 ? env : undefined
  }

  /**
   * Build default layout for core24 with GNOME platform content snaps (non-extension mode)
   * This allows the app to access libraries from the gnome-46-2404 and mesa-2404 content snaps
   */
  private buildDefaultLayout(options: SnapOptions24): Record<string, any> | undefined {
    // If user provides custom layout, use that instead
    if (options.layout) {
      return options.layout
    }

    // Default layout for core24 Electron apps using GNOME content snaps WITHOUT extension
    return {
      "/usr/lib/$CRAFT_ARCH_TRIPLET_BUILD_FOR/webkit2gtk-4.0": {
        bind: "$SNAP/gnome-platform/usr/lib/$CRAFT_ARCH_TRIPLET_BUILD_FOR/webkit2gtk-4.0",
      },
      "/usr/lib/$CRAFT_ARCH_TRIPLET_BUILD_FOR/webkit2gtk-4.1": {
        bind: "$SNAP/gnome-platform/usr/lib/$CRAFT_ARCH_TRIPLET_BUILD_FOR/webkit2gtk-4.1",
      },
      "/usr/share/xml/iso-codes": {
        bind: "$SNAP/gnome-platform/usr/share/xml/iso-codes",
      },
      "/usr/share/libdrm": {
        bind: "$SNAP/gpu-2404/libdrm",
      },
      "/usr/share/drirc.d": {
        symlink: "$SNAP/gpu-2404/drirc.d",
      },
    }
  }

  /**
   * Process hooks directory into hook definitions
   */
  private async processHooks(hooksPath: string): Promise<Record<string, any> | undefined> {
    try {
      const buildResourcesDir = this.packager.buildResourcesDir
      const hooksDir = path.resolve(buildResourcesDir, hooksPath)
      if (!hooksDir.startsWith(buildResourcesDir + path.sep) && hooksDir !== buildResourcesDir) {
        throw new InvalidConfigurationError(`snapcraft.core24.hooks must resolve within the build resources directory (got "${hooksDir}")`)
      }
      const hookFiles = await readdir(hooksDir)

      if (hookFiles.length === 0) {
        return undefined
      }

      const hooks: Record<string, any> = {}
      for (const hookFile of hookFiles) {
        const hookName = path.basename(hookFile, path.extname(hookFile))
        if (!isValidKey(hookName)) {
          throw new InvalidConfigurationError(`Invalid hook name: ${hookName}`)
        }
        hooks[hookName] = {
          // Hook definitions will be populated by snapcraft from the files
          // Just register that these hooks exist
        }
      }

      return hooks
    } catch (e: any) {
      log.error({ message: e.message }, "error processing Snap hooks directory")
      throw e
    }
  }

  /**
   * Normalize assumes list (can be string or array)
   */
  normalizeAssumesList(assumes: Array<string> | string | Nullish): string[] | undefined {
    if (!assumes) {
      return undefined
    }
    if (typeof assumes === "string") {
      return [assumes]
    }
    return assumes.length > 0 ? assumes : undefined
  }

  /**
   * Process plugs or slots into root-level definitions and app-level references
   */
  processPlugOrSlots<T extends Array<string | SlotDescriptor | PlugDescriptor> | SlotDescriptor | PlugDescriptor | null>(
    items: T
  ): {
    root: Record<string, unknown> | undefined
    app: string[] | undefined
  } {
    if (!items || (Array.isArray(items) && items.length === 0)) {
      return { root: undefined, app: undefined }
    }
    const root: Record<string, unknown> = {}
    const app: string[] = []

    // Handle single descriptor object
    if (!Array.isArray(items)) {
      Object.entries(items).forEach(([name, config]) => {
        if (!isValidKey(name)) {
          throw new Error(`Invalid plug/slot name: ${name}`)
        }
        root[name] = config
        app.push(name)
      })
      return { root, app }
    }

    // Handle array - support "default" keyword
    const processedItems = this.expandDefaultsInArray(items, this.defaultPlugs)
    for (const item of processedItems ?? []) {
      if (typeof item === "string") {
        // Simple string reference
        app.push(item)
      } else {
        // Descriptor object with configuration
        Object.entries(item).forEach(([name, config]) => {
          if (!isValidKey(name)) {
            throw new Error(`Invalid plug/slot name: ${name}`)
          }
          root[name] = config
          app.push(name)
        })
      }
    }

    return { root: Object.keys(root).length > 0 ? root : undefined, app: app.length > 0 ? app : undefined }
  }

  /**
   * Expand "default" keyword in arrays of anything
   */
  private expandDefaultsInArray<T>(items: T[] | Nullish, defaults: T[]): T[] | undefined {
    const result = expandDefaultKeyword(items ?? [], defaults)
    return result.length > 0 ? result : undefined
  }
}
