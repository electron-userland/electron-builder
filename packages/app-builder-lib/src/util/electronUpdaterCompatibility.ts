import * as semver from "semver"
import { DEFAULT_TARGET, type Platform } from "../core.js"
import type { PlatformSpecificBuildOptions } from "../options/PlatformSpecificBuildOptions.js"
import type { AppElectronUpdater } from "./packageMetadata.js"

/** Default `electronUpdaterCompatibility`: the electron-updater versions the installed apps are assumed to ship. */
export const DEFAULT_ELECTRON_UPDATER_COMPATIBILITY = ">=7"

/** v27 breaking-changes entry on the block map format following `electronUpdaterCompatibility`, linked from the build warning and error. */
export const BLOCK_MAP_FORMAT_DOCS_URL = "https://www.electron.build/docs/migration/v27-build-changes#block-map-format-follows-electronupdatercompatibility"

/** electron-updater versions before this one cannot read the binary block map; for ranges (`electronUpdaterCompatibility`). */
export const BINARY_BLOCK_MAP_MIN_UPDATER = "7.0.0"

/**
 * The first electron-updater release that reads the binary block map: the 7.0.0 prereleases up to 7.0.0-alpha.12 (npm `next`)
 * cannot, though a range such as `>=7` reads as electron-updater 7.
 */
export const BINARY_BLOCK_MAP_MIN_UPDATER_RELEASE = "7.0.0-alpha.13"

/**
 * The first electron-updater release that rejects update checks and downloads until the app sets `autoUpdater.crossOriginHeaders`:
 * the releases up to 7.0.0-alpha.13 (npm `next`) have no such property.
 */
export const CROSS_ORIGIN_HEADERS_MIN_UPDATER_RELEASE = "7.0.0-alpha.14"

/**
 * Whether the app's electron-updater (an installed version or a declared range) may reject update checks until the app sets
 * `autoUpdater.crossOriginHeaders`: one whose version cannot be read (`catalog:`, a dist-tag) may.
 */
export function mayRequireCrossOriginHeaders(updater: Pick<AppElectronUpdater, "version" | "isUnresolvable">): boolean {
  return mayBeAtLeast(updater, CROSS_ORIGIN_HEADERS_MIN_UPDATER_RELEASE)
}

/** The first electron-updater release that reads `autoUpdater.allowUnverifiedLinuxPackages`; earlier releases ignore the property. */
export const ALLOW_UNVERIFIED_LINUX_PACKAGES_MIN_UPDATER_RELEASE = "7.0.0-alpha.5"

/**
 * The first electron-updater release with the `TarGzUpdater`: an earlier one picks the `AppImageUpdater` for an app installed from a
 * `tar.gz` archive that names its package type, and fails.
 */
export const TAR_GZ_UPDATER_MIN_UPDATER_RELEASE = "7.0.0-alpha.18"

/**
 * Whether the `electronUpdaterCompatibility` range includes only electron-updater versions with the `TarGzUpdater`. A range such as `">=7"`
 * (the default) qualifies although 7.0.0 prereleases without it are published: the build checks the app's own electron-updater
 * against {@link TAR_GZ_UPDATER_MIN_UPDATER_RELEASE}. A range that names such a prerelease (`">=7.0.0-alpha.17"`) does not.
 */
export function isTarGzUpdaterSupported(range: string): boolean {
  return !semver.intersects(range, "<7.0.0") || !semver.intersects(range, `<${TAR_GZ_UPDATER_MIN_UPDATER_RELEASE}`, { includePrerelease: true })
}

/**
 * Whether the app's electron-updater (an installed version or a declared range) may honor `autoUpdater.allowUnverifiedLinuxPackages`:
 * one whose version cannot be read (`catalog:`, a dist-tag) may.
 */
export function maySupportAllowUnverifiedLinuxPackages(updater: Pick<AppElectronUpdater, "version" | "isUnresolvable">): boolean {
  return mayBeAtLeast(updater, ALLOW_UNVERIFIED_LINUX_PACKAGES_MIN_UPDATER_RELEASE)
}

/** Whether the version or range of `updater` may include `release` or a later one; true when it cannot be read. */
function mayBeAtLeast(updater: Pick<AppElectronUpdater, "version" | "isUnresolvable">, release: string): boolean {
  const range = updater.isUnresolvable ? null : semver.validRange(updater.version, { includePrerelease: true })
  return range == null || !semver.gtr(release, range, { includePrerelease: true })
}

/** Whether the `electronUpdaterCompatibility` range includes only electron-updater versions that read the binary block map. */
export function isBinaryBlockMapSupported(range: string): boolean {
  // no includePrerelease: it would make ">=7" intersect "<7.0.0" at the 7.0.0-0 prerelease point
  return !semver.intersects(range, `<${BINARY_BLOCK_MAP_MIN_UPDATER}`)
}

/** electron-updater versions before this one cannot read a `provider: r2` feed (ERR_UPDATER_UNSUPPORTED_PROVIDER); for ranges (`electronUpdaterCompatibility`). */
export const R2_FEED_MIN_UPDATER = "7.0.0"

/**
 * The first electron-updater release that reads a `provider: r2` feed: the 7.0.0 prereleases up to 7.0.0-alpha.4 (npm `next`)
 * cannot, though a range such as `>=7` reads as electron-updater 7.
 */
export const R2_FEED_MIN_UPDATER_RELEASE = "7.0.0-alpha.5"

/** Whether the `electronUpdaterCompatibility` range includes only electron-updater versions that read a `provider: r2` feed. */
export function isR2FeedSupported(range: string): boolean {
  // no includePrerelease, as in isBinaryBlockMapSupported
  return !semver.intersects(range, `<${R2_FEED_MIN_UPDATER}`)
}

/**
 * Whether the app's electron-updater (an installed version or a declared range) may be a release that cannot read a `provider: r2`
 * feed; false when its version cannot be read (`catalog:`, a dist-tag), where `electronUpdaterCompatibility` alone decides.
 */
export function mayRejectR2Feed(updater: Pick<AppElectronUpdater, "version" | "isUnresolvable">): boolean {
  const range = updater.isUnresolvable ? null : semver.validRange(updater.version, { includePrerelease: true })
  return range != null && semver.intersects(range, `<${R2_FEED_MIN_UPDATER_RELEASE}`, { includePrerelease: true })
}

/**
 * Whether a build with the `blockmap` option `value` writes binary `.blockmap` files for `range`, without the validation and
 * warning of `resolveBlockMapFormat`.
 */
export function writesBinaryBlockMap(value: unknown, range: string): boolean {
  return value !== "v2" && isBinaryBlockMapSupported(range)
}

/** The `electronUpdaterCompatibility` range that applies to a platform: the platform option, then the root option, then the default. */
export function resolveElectronUpdaterCompatibility(
  platformOptions: Pick<PlatformSpecificBuildOptions, "electronUpdaterCompatibility"> | null | undefined,
  config: Pick<PlatformSpecificBuildOptions, "electronUpdaterCompatibility">
): string {
  return platformOptions?.electronUpdaterCompatibility || config.electronUpdaterCompatibility || DEFAULT_ELECTRON_UPDATER_COMPATIBILITY
}

type CompatibilityOptions = Pick<PlatformSpecificBuildOptions, "electronUpdaterCompatibility">
type PlatformKey = "mac" | "win" | "linux"

/** The targets whose `.blockmap` file electron-updater reads, by platform; `DEFAULT_TARGET` (an NSIS installer, a zip and a dmg) among them. */
const BLOCK_MAP_FILE_TARGETS: Readonly<Record<PlatformKey, ReadonlyArray<string>>> = {
  // not the portable executable, nor nsis-web, whose package embeds its map
  win: [DEFAULT_TARGET, "nsis"],
  // MacUpdater downloads only the zip, so a dmg's map is never read
  mac: [DEFAULT_TARGET, "zip"],
  // an AppImage embeds its map
  linux: [],
}

/** What the app's own electron-updater has to read on one platform of a build. */
export interface ElectronUpdaterRequirement {
  readonly platform: string
  /** the `electronUpdaterCompatibility` of the platform */
  readonly range: string
  /** whether the platform publishes binary `.blockmap` files that electron-updater reads */
  readonly binaryBlockMap: boolean
  /** whether the platform publishes a `tar.gz` archive that electron-updater's `TarGzUpdater` installs (`linux.tarGzAutoUpdate`) */
  readonly tarGzUpdater: boolean
}

/**
 * The requirement of each platform a build targets, resolved as the targets resolve them (`platformOptions`, then the root option,
 * then the default). `builtTargets`: the target names each platform builds (see `resolveTargetNames`).
 */
export function electronUpdaterRequirements(
  config: CompatibilityOptions & { readonly blockmap?: unknown } & {
    readonly [platform in PlatformKey]?: (CompatibilityOptions & { readonly tarGzAutoUpdate?: boolean | null }) | null
  },
  builtTargets: Iterable<readonly [Pick<Platform, "name" | "buildConfigurationKey">, Iterable<string>]>
): Array<ElectronUpdaterRequirement> {
  const requirements: Array<ElectronUpdaterRequirement> = []
  for (const [{ name, buildConfigurationKey: key }, targetNames] of builtTargets) {
    const isKnown = key === "mac" || key === "win" || key === "linux"
    const range = resolveElectronUpdaterCompatibility(isKnown ? config[key] : null, config)
    const names = [...targetNames]
    const writesBlockMapFile = isKnown && names.some(it => BLOCK_MAP_FILE_TARGETS[key].includes(it))
    requirements.push({
      platform: name,
      range,
      binaryBlockMap: writesBlockMapFile && writesBinaryBlockMap(config.blockmap, range),
      tarGzUpdater: key === "linux" && names.includes("tar.gz") && config.linux?.tarGzAutoUpdate === true && isTarGzUpdaterSupported(range),
    })
  }
  return requirements
}
