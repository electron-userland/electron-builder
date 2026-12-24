import { createRequire } from "node:module"
import {
  ALL_PLATFORM_KEYS,
  AZURE_KNOWN_FIELDS,
  collectExplicitReincludes,
  DEFAULT_EXCLUDED_EXTENSIONS,
  ELECTRON_DOWNLOAD_DROPPED,
  FILE_OPTION_KEYS,
  formatLegacyOptionMessage,
  MAC_SIGN_FIELDS,
  MAC_SIGN_REMOVED_FIELDS,
  MAC_UNIVERSAL_FIELDS,
  NSIS_CONFIG_KEYS,
  RESOLVED_LEGACY_CONFIG_OPTIONS,
} from "app-builder-lib/internal"
import { log, orNullIfFileNotExist } from "builder-util"
import { asArray, isLoopbackHostname, isValidPublisherNameDn } from "builder-util-runtime"
import { resolveDefaultKeywordList } from "builder-util/internal"
import { promises as fs } from "fs"
import * as path from "path"
import type { Argv } from "yargs"
import { loadTypeScript, migrateProgrammaticSource } from "./migrate-schema-programmatic.js"

const _require = createRequire(import.meta.url)

// ─── Public types ─────────────────────────────────────────────────────────────

export interface MigrationChange {
  readonly key: string
  readonly description: string
  /**
   * Set on a change that rewrites a value a v27 config can have as well: the redundant root `asar: true`, and a bare `mac`/`mas`/`masDev`
   * `sign: null`, which v26 read as "no custom signer" and v27 reads as "do not sign". Such a change alone does not show v26 options.
   */
  readonly validInV27?: true
}

export interface MigrationResult {
  readonly migrated: Record<string, any>
  readonly changes: MigrationChange[]
  readonly warnings: string[]
  /** Informational notices that are not config changes — they never flip `modified` or trigger a file write. */
  readonly advisories: string[]
  readonly modified: boolean
}

// ─── Pure migration logic ─────────────────────────────────────────────────────

// The v26 -> v27 key mapping is owned by app-builder-lib so the runtime guard
// (`checkLegacyConfiguration`) and this migrator cannot drift apart. Re-exported here because these
// names are part of this module's existing public surface.
export { AZURE_KNOWN_FIELDS, ELECTRON_DOWNLOAD_DROPPED, MAC_SIGN_FIELDS, MAC_SIGN_REMOVED_FIELDS, MAC_UNIVERSAL_FIELDS } from "app-builder-lib/internal"

// Advisory surfaced (informational only — never rewrites the config) when a project builds an nsis-web target. electron-updater rejects web-installer
// updates unless disableWebInstaller is false (an install made by an nsis-web installer that writes the resources/package-type marker opts in automatically).
export const NSIS_WEB_ADVISORY =
  "nsis-web target detected. electron-updater rejects web-installer updates (ERR_UPDATER_WEB_INSTALLER_DISABLED) unless autoUpdater.disableWebInstaller is false; " +
  "an install made by an nsis-web installer that writes the resources/package-type marker opts in automatically, so set autoUpdater.disableWebInstaller = false in your main process " +
  "(a runtime setting, not a build-config key) for installs made by an installer without the marker or when switching from nsis to nsis-web. " +
  "The nsis-web installer also verifies a --package-file package, and a package downloaded from the URL derived from the publish configuration (no nsisWeb.appPackageUrl), against its built-in hashes; " +
  "set nsisWeb.allowUnverifiedAppPackage: true only if one installer is used with packages of other builds. " +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#disablewebinstaller-defaults-to-true"

// Advisory surfaced when nsis/nsisWeb installs per-machine. electron-builder sets isAdminRightsRequired in the update info of per-machine builds,
// so electron-updater starts those updates through elevate.exe (where the current user cannot modify it) and skips them in the automatic install at launch.
export const NSIS_PER_MACHINE_UPDATE_ADVISORY =
  "nsis/nsisWeb perMachine: true detected. electron-updater starts a per-machine update through elevate.exe when the current user cannot modify elevate.exe, its folder " +
  "or the install folder of the app (an app that runs with administrator rights starts the installer directly), and does not install it automatically at launch " +
  'with autoInstallEvent "onNextLaunch": call autoUpdater.installPendingUpdateIfAvailable(). ' +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-per-machine-builds-set-isadminrightsrequired"

// Advisory surfaced when a custom win.sign.sign hook has no publisherName. Such a build fails when it writes app-update.yml.
export const WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY =
  "win.sign.sign (custom signing hook) without win.sign.publisherName detected. A signed build that writes app-update.yml " +
  "(an nsis, nsis-web or electronUpdaterAware appx target with a publish configuration, including one inferred from a GitHub repository) fails with InvalidConfigurationError " +
  "because electron-builder cannot tell which certificate the hook signs with (a certificate in the config or from WIN_CSC_LINK / CSC_LINK doesn't supply the publisher name of a hook). " +
  "Set win.sign.publisherName to the subject of the certificate your hook signs with, or win.verifyUpdateCodeSignature: false only if your updates are not Authenticode-signed. " +
  "See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-is-validated-against-the-signing-certificate"

// Advisory surfaced when win.sign.publisherName has an entry that is not a distinguished name (DN), e.g. a bare name. Such a build
// fails, because electron-updater never matches such an entry.
export const WIN_PUBLISHER_NAME_DN_ADVISORY =
  "win.sign.publisherName that is not a distinguished name detected. Every publisherName entry must be in distinguished name (DN) " +
  'format, e.g. "CN=My Company, O=My Company, C=US": electron-updater never matches a bare name, so the build fails with InvalidConfigurationError. ' +
  "Set win.sign.publisherName to the certificate subject (on Windows, (Get-AuthenticodeSignature <signed .exe>).SignerCertificate.Subject prints it), " +
  "or remove it to derive CN=<common name> from the signing certificate; " +
  'a custom win.sign.sign hook, Azure Trusted Signing (type: "azure") and PKCS#11 without certificateFile need publisherName. ' +
  "See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-must-be-a-distinguished-name"

// Advisory surfaced when Windows signing is disabled (win.sign: false / null) or win.sign.publisherName is null, while
// win.verifyUpdateCodeSignature is not false. A build that writes app-update.yml without publisherName fails, because
// electron-updater rejects every update of such an app; publisherName: null is not an opt-out.
export const WIN_MISSING_PUBLISHER_NAME_ADVISORY =
  "win.sign: false / null or win.sign.publisherName: null detected without win.verifyUpdateCodeSignature: false. A build that writes app-update.yml " +
  "(an nsis, nsis-web or electronUpdaterAware appx target with a publish configuration, including one inferred from a GitHub repository) fails with " +
  "InvalidConfigurationError when it has no publisherName, because electron-updater rejects every update of such an app; publisherName: null is not an opt-out. " +
  'Sign the build, set win.sign: { type: "signtool", publisherName: ["CN=..."] } to the subject of the certificate that signs your installer (e.g. when you sign outside electron-builder), ' +
  "or set win.verifyUpdateCodeSignature: false to opt out of update signature verification explicitly. " +
  "See https://www.electron.build/docs/migration/v27-build-changes#missing-publishername-fails-update-verification"

/** True when `publisherName` (a string or a list) has an entry that is not a distinguished name. */
export function hasInvalidPublisherNameDn(publisherName: unknown): boolean {
  if (publisherName == null) {
    return false
  }
  return (Array.isArray(publisherName) ? publisherName : [publisherName]).some(it => !isValidPublisherNameDn(it))
}

// Advisory surfaced when a mac config does not name both its entitlements files (the app's, and the inherit one of its nested code), also for a
// custom signer, which names neither. Neither the bundled default nor the per-file defaults of nested code, except the plugin helper's, grant
// allow-unsigned-executable-memory or disable-library-validation, which only fails at runtime.
export const MAC_ENTITLEMENTS_ADVISORY =
  "Without sign.entitlements or build/entitlements.mac.plist, a mac build signs the app with the bundled default entitlements, which grant com.apple.security.cs.allow-jit only, " +
  "and without sign.entitlementsInherit or build/entitlements.mac.inherit.plist, its nested code with @electron/osx-sign's per-file defaults, " +
  "which grant neither allow-unsigned-executable-memory nor disable-library-validation (except the plugin helper). " +
  "If your app loads native modules, frameworks or plugins signed by another Team ID (or unsigned), grant those entitlements in build/entitlements.mac.plist, " +
  "and in build/entitlements.mac.inherit.plist (or sign.entitlementsInherit) when a helper process such as a utilityProcess or a nodeIntegration renderer loads them. " +
  "In optionsForFile, a custom mac.sign signer receives build/entitlements.mac.plist or the bundled default for the app, " +
  "and build/entitlements.mac.inherit.plist or no entitlements file for its nested code. " +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#macos-default-entitlements-tightened"

// Advisory surfaced when a mas/masDev config does not name both its entitlements files, also for a custom signer: a MAS build has no bundled default
// and signs with @electron/osx-sign's sandboxed defaults.
export const MAS_ENTITLEMENTS_ADVISORY =
  "Without sign.entitlements or build/entitlements.mas.plist, a mas or masDev build signs the app with @electron/osx-sign's default.mas.plist, which enables the App Sandbox, " +
  "and without sign.entitlementsInherit or build/entitlements.mas.inherit.plist, its nested code with @electron/osx-sign's default.mas.child.plist, which inherits the App Sandbox. " +
  "If your MAS app needs other entitlements, grant them in build/entitlements.mas.plist, and in build/entitlements.mas.inherit.plist (or sign.entitlementsInherit) for its nested code. " +
  "A custom signer receives these files in optionsForFile, and no entitlements file where they are missing. " +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#macos-default-entitlements-tightened"

// Advisory surfaced when forceCodeSigning is set. forceCodeSigning also covers notarization and update-manifest signing, and verifies the signatures the build produces.
export const FORCE_CODE_SIGNING_ADVISORY =
  "forceCodeSigning detected. It fails the build when macOS notarization (no APPLE_* credentials) or update-manifest signing (no ELECTRON_BUILDER_UPDATE_SIGN_KEY) is skipped, " +
  "also in builds that do not publish, and fails macOS builds on hosts other than macOS and in pull-request builds; it also verifies the signatures the build produces. " +
  "Provide the credentials wherever it is set, opt out explicitly with mac.notarize: false / updateManifest: false, or turn it off in builds that cannot sign: " +
  "-c.forceCodeSigning=false, or -c.<platform>.forceCodeSigning=false (e.g. -c.mac.forceCodeSigning=false, -c.mas.forceCodeSigning=false) where a platform block sets it, " +
  "since a platform value wins over the root one. " +
  "See https://www.electron.build/docs/migration/v27-build-changes#forcecodesigning-covers-notarization-and-update-manifests"

// Advisory surfaced for mac.notarize: true, which requires notarization: a build that notarizes fails at build start without notarization credentials.
export const MAC_NOTARIZE_TRUE_ADVISORY =
  "mac.notarize: true detected. A build that notarizes (on a macOS host, outside a pull-request build, with signing on; a pkg installer whenever it is built) " +
  "fails at build start without notarization credentials: APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER, or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID, " +
  "or APPLE_KEYCHAIN_PROFILE (and, optionally, APPLE_KEYCHAIN). Leave notarize unset to notarize only when the credentials are set. " +
  "See https://www.electron.build/docs/migration/v27-build-changes#mac-notarize-true-requires-credentials"

// Advisory surfaced when a generic publish url carries a query string (typically a token). Same rule and solution as the build warning
// (PublishManager's warnAboutGenericFeedQuery): the feed query stays on the feed's origin, and the app's autoUpdater.crossOriginHeaders
// chooses the request headers sent to another origin.
export const FEED_QUERY_ADVISORY =
  "generic publish url with a query string detected. electron-updater adds the feed url's query string only to requests on the feed's origin (scheme, host and port), " +
  "such as the channel file and the relative download URLs electron-builder writes: a URL on another origin, such as an absolute download url in latest*.yml, " +
  "keeps its own query string and is requested without the feed's. The request headers from requestHeaders / addAuthHeader go to every request on the feed's origin, " +
  "and to a request or redirect to another origin only the ones the app's autoUpdater.crossOriginHeaders keeps for it. " +
  "If a download on another origin needs the credential, serve the update files from the feed origin (relative files[].url, the default), use pre-signed URLs, " +
  "or send the credential as a request header (requestHeaders / addAuthHeader) that the app's autoUpdater.crossOriginHeaders keeps for the origin that needs it. " +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin"

// Advisory surfaced for a publish feed that electron-updater requests over plain http to a host that is not loopback. Same rule and
// solution as the build warning (PublishManager's warnAboutInsecureFeed).
export const INSECURE_FEED_ADVISORY =
  'publish feed over plain http to a host that is not loopback detected (a generic or custom url, a github protocol: "http" or an s3 endpoint). ' +
  "electron-updater rejects every update request over http to a host that is not loopback (localhost, 127.0.0.0/8, ::1) with ERR_UPDATER_INSECURE_FEED, " +
  "unless the app sets autoUpdater.allowInsecureFeed (meant for dev runs: autoUpdater.allowInsecureFeed = !app.isPackaged). Serve the updates over https. " +
  "See https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https"

// Advisory surfaced for a GitHub publish entry that sets tagNamePrefix: "" without vPrefixedTagName. The value is left as it is: migrate-schema
// cannot tell an empty prefix that v26 ignored from one set for v27, or from the one it writes for vPrefixedTagName: false. Shared with the
// JS/TS codemod.
export const GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY =
  'GitHub publish tagNamePrefix: "" detected. An empty tagNamePrefix gives unprefixed release tags ("<version>"); v26 ignored it and tagged "v<version>" ' +
  'unless the entry also set vPrefixedTagName: false. To keep v-prefixed tags, set tagNamePrefix: "v". ' +
  "See https://www.electron.build/docs/migration/v27-config-changes#githuboptions-gitlaboptions-vprefixedtagname"

/**
 * Whether electron-updater requests the feed of the publish entry `entry` over plain http to a host that is not loopback, as the build
 * warns for it (see PublishManager's warnAboutInsecureFeed): a generic or custom `url`, a github `protocol: "http"` (the `host`, github.com
 * by default) or an s3 `endpoint` without `accelerate`. A value that is not a string (or, for `accelerate`, not a boolean) is not read.
 *
 * @internal exported for migrate-schema-programmatic
 */
export function isInsecureFeedEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) {
    return false
  }
  let url: unknown
  if (entry.provider === "generic" || entry.provider === "custom") {
    url = entry.url
  } else if (entry.provider === "github") {
    const host: unknown = entry.host === undefined ? "github.com" : entry.host
    url = entry.protocol === "http" && typeof host === "string" ? `http://${host}` : null
  } else if (entry.provider === "s3") {
    url = entry.accelerate === undefined || entry.accelerate === false ? entry.endpoint : null
  }
  if (typeof url !== "string") {
    return false
  }
  try {
    const feed = new URL(url)
    return feed.protocol === "http:" && !isLoopbackHostname(feed.hostname)
  } catch {
    return false
  }
}

/**
 * macOS signing/universal fields that v26 accepted as `null` (meaning "unset") but whose v27 type has no `null`
 * branch, so a moved `null` would fail validation. They are dropped instead of moved. `identity: null` is not in
 * this list — it means "skip signing" and `sign.identity` still accepts it.
 */
export const MAC_NULL_MEANS_UNSET_FIELDS: ReadonlySet<string> = new Set(["type", "provisioningProfile", "binaries", "signIgnore", "singleArchFiles", "x64ArchFiles"])

/** Platform keys that accepted a platform-level `asarUnpack` in v26. */
export const ASAR_PLATFORM_KEYS = ["mac", "mas", "masDev", "win", "linux"] as const

/** v26 `snap` options that the v27 `snapcraft.core24` shape does not accept (core24 uses the snapcraft CLI directly). */
export const SNAP_CORE24_UNSUPPORTED = ["allowNativeWayland", "useTemplateApp"] as const

/** A target name resolved like the build does: an ":<arch>" suffix is dropped and the name is lowercased ("RPM:x64" → "rpm"). */
export function normalizeTargetName(target: string): string {
  const suffixPos = target.lastIndexOf(":")
  return (suffixPos > 0 ? target.substring(0, suffixPos) : target).toLowerCase()
}

/** True when `target` (a string such as "deb" or "deb:arm64", a `{ target }` object, or an array of either) selects one of `names`. */
function hasTarget(target: any, names: ReadonlyArray<string>): boolean {
  if (target == null) {
    return false
  }
  if (typeof target === "string") {
    return names.includes(normalizeTargetName(target))
  }
  if (Array.isArray(target)) {
    return target.some(it => hasTarget(it, names))
  }
  if (typeof target === "object") {
    return hasTarget(target.target, names)
  }
  return false
}

/** True when the build config selects one of `names` (via `<platform>.target` or the global target). */
function detectTarget(config: Record<string, any>, platform: "win" | "linux", names: ReadonlyArray<string>): boolean {
  return hasTarget(config[platform]?.target, names) || hasTarget(config.target, names)
}

/**
 * True when a custom `win.sign.sign` hook signs without `publisherName` and update signature verification is on (a certificate
 * in the config doesn't matter: a hook always needs publisherName). Evaluated on the migrated config, so a v26
 * `win.signtoolOptions.sign` counts too.
 */
function detectSignHookWithoutPublisherName(config: Record<string, any>): boolean {
  const win = config.win
  const sign = isPlainObject(win) ? win.sign : null
  // a function-valued hook cannot occur here: migrateConfig works on a JSON copy of the config
  return isPlainObject(sign) && typeof sign.sign === "string" && sign.publisherName === undefined && win.verifyUpdateCodeSignature !== false
}

/**
 * True when win.sign.publisherName has an entry that is not a distinguished name. Evaluated on the migrated config,
 * so a v26 `win.signtoolOptions.publisherName` / `win.azureSignOptions.publisherName` counts too.
 */
function detectPublisherNameWithoutDn(config: Record<string, any>): boolean {
  const sign = isPlainObject(config.win) ? config.win.sign : null
  return isPlainObject(sign) && hasInvalidPublisherNameDn(sign.publisherName)
}

/**
 * True when no publisherName can resolve while update signature verification is on: win.sign is false / null (a v26
 * signExecutable / signAndEditExecutable: false migrates to win.sign: false), or win.sign.publisherName is null (a v26
 * win.signtoolOptions / win.azureSignOptions publisherName: null migrates there). Evaluated on the migrated config.
 */
function detectMissingPublisherName(config: Record<string, any>): boolean {
  const win = config.win
  if (!isPlainObject(win) || win.verifyUpdateCodeSignature === false) {
    return false
  }
  return win.sign === false || win.sign === null || (isPlainObject(win.sign) && win.sign.publisherName === null)
}

/** The macOS sections in the order the build cascades them: a mas build reads mac and mas, a masDev build all three. */
const MAC_SIGN_CASCADE = ["mac", "mas", "masDev"] as const

/**
 * True when one of the `platforms` sections signs the app or its nested code with electron-builder's defaults: the `sign` its build reads (the
 * `sign` of each section of {@link MAC_SIGN_CASCADE} up to it, where an object merges into an object and replaces any other value) names no
 * `entitlements` or no `entitlementsInherit` file (null and "" are unset, as in the build). `sign.identity: null` (skip signing) bypasses the
 * defaults; a custom signer names no file.
 */
function detectDefaultMacEntitlements(config: Record<string, any>, platforms: ReadonlyArray<(typeof MAC_SIGN_CASCADE)[number]>): boolean {
  const namesFile = (file: unknown) => file != null && file !== ""
  return platforms.some(p => {
    if (!isPlainObject(config[p])) {
      return false
    }
    let sign: unknown
    for (const section of MAC_SIGN_CASCADE.slice(0, MAC_SIGN_CASCADE.indexOf(p) + 1)) {
      const own: unknown = isPlainObject(config[section]) ? config[section].sign : undefined
      if (own !== undefined) {
        sign = isPlainObject(sign) && isPlainObject(own) ? { ...sign, ...own } : own
      }
    }
    return !(isPlainObject(sign) && (sign.identity === null || (namesFile(sign.entitlements) && namesFile(sign.entitlementsInherit))))
  })
}

/** True when a root or platform/target-level `publish` (walked like step 7) has a generic provider whose url has a query string. */
function detectGenericFeedQuery(config: Record<string, any>): boolean {
  return [config, ...Object.values(config)].some(
    section =>
      isPlainObject(section) &&
      (Array.isArray(section.publish) ? section.publish : [section.publish]).some(
        (entry: any) => isPlainObject(entry) && entry.provider === "generic" && typeof entry.url === "string" && entry.url.includes("?")
      )
  )
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Applies all v26→v27 config transformations to a parsed config object.
 * Pure function — no I/O, safe to call in tests.
 */
export function migrateConfig(raw: Record<string, any>): MigrationResult {
  const c: Record<string, any> = JSON.parse(JSON.stringify(raw))
  const changes: MigrationChange[] = []
  const warnings: string[] = []
  const advisories: string[] = []

  // ── 1. electronCompile ────────────────────────────────────────────────────
  if ("electronCompile" in c) {
    delete c.electronCompile
    changes.push({ key: "electronCompile", description: "removed electronCompile (unsupported since v27; migrate to electron-vite, esbuild, or webpack)" })
  }

  // ── 2. Removed framework fields ──────────────────────────────────────────
  for (const key of ["framework", "nodeVersion", "launchUiVersion"] as const) {
    if (key in c) {
      delete c[key]
      changes.push({ key, description: `removed ${key} (Electron is the only supported framework in v27)` })
    }
  }

  // ── 2b. disableDefaultIgnoredFiles removed (root + platform configs) ──────
  // mas/masDev are MacConfiguration-derived, so they accept the (now-removed) key too.
  for (const obj of [c, c.mac, c.mas, c.masDev, c.win, c.linux]) {
    if (obj != null && typeof obj === "object" && "disableDefaultIgnoredFiles" in obj) {
      delete obj.disableDefaultIgnoredFiles
      changes.push({
        key: "disableDefaultIgnoredFiles",
        description: "removed disableDefaultIgnoredFiles (in v27, include a default-excluded file via an explicit `fileOptions.files` glob, e.g. `**/*.obj`)",
      })
    }
  }

  // ── 2c. linux.syncDesktopName removed (always-on in v27) ──────────────────
  // The flag is gone from the type; the behaviour it gated (deriving the installed .desktop filename
  // from desktopName) is now always on. Leaving the key would fail v27 schema validation (noExtraProps).
  if (c.linux != null && typeof c.linux === "object" && "syncDesktopName" in c.linux) {
    const wasDisabled = c.linux.syncDesktopName === false
    delete c.linux.syncDesktopName
    changes.push({
      key: "linux.syncDesktopName",
      description: "removed linux.syncDesktopName (the installed .desktop filename is always synced from desktopName in v27)",
    })
    if (wasDisabled) {
      warnings.push(
        "linux.syncDesktopName: false disabled desktop-name syncing in v26. In v27 the installed .desktop filename is always derived from `desktopName` " +
          "(falling back to executableName). If you relied on the old filename, set `desktopName` explicitly to control it."
      )
    }
  }

  // ── 3. npmSkipBuildFromSource → buildDependenciesFromSource ───────────────
  if ("npmSkipBuildFromSource" in c) {
    // will be picked up by the nativeModules step below
    if (!("buildDependenciesFromSource" in c)) {
      c.buildDependenciesFromSource = !c.npmSkipBuildFromSource
    }
    delete c.npmSkipBuildFromSource
    changes.push({ key: "npmSkipBuildFromSource", description: "renamed npmSkipBuildFromSource → buildDependenciesFromSource (then grouped under nativeModules)" })
  }

  // ── 4. nativeModules grouping ─────────────────────────────────────────────
  const rootNativeKeys = ["buildDependenciesFromSource", "nodeGypRebuild", "npmRebuild", "nativeRebuilder"] as const
  if (rootNativeKeys.some(k => k in c)) {
    const sub: Record<string, any> = { ...(c.nativeModules ?? {}) }
    for (const key of ["buildDependenciesFromSource", "nodeGypRebuild", "npmRebuild"] as const) {
      if (key in c) {
        sub[key] = c[key]
        delete c[key]
        changes.push({ key, description: `moved ${key} → nativeModules.${key}` })
      }
    }
    if ("nativeRebuilder" in c) {
      if (c.nativeRebuilder === "legacy") {
        // v27 dropped the app-builder binary rebuilder; rebuildMode only selects @electron/rebuild's mode.
        warnings.push(
          'nativeRebuilder: "legacy" (the app-builder binary rebuilder) was removed in v27 — native modules are always rebuilt with @electron/rebuild. ' +
            'The value was dropped, so the default nativeModules.rebuildMode ("sequential") applies.'
        )
      } else {
        sub.rebuildMode = c.nativeRebuilder
      }
      delete c.nativeRebuilder
      changes.push({ key: "nativeRebuilder", description: "renamed nativeRebuilder → nativeModules.rebuildMode" })
    }
    if (Object.keys(sub).length > 0 || c.nativeModules != null) {
      c.nativeModules = sub
    }
  }

  // ── 5. Legacy asar keys → asarUnpack ─────────────────────────────────────
  // Hyphenated root-level variants
  for (const old of ["asar-unpack", "asar-unpack-dir"] as const) {
    if (old in c) {
      c.asarUnpack = mergeAsarUnpack(c.asarUnpack, c[old])
      delete c[old]
      changes.push({ key: old, description: `renamed ${old} → asarUnpack` })
    }
  }
  // Nested asar.unpackDir (legacy pre-v26; asar.unpack is now the canonical location, handled in step 11)
  if (c.asar != null && typeof c.asar === "object") {
    if ("unpackDir" in c.asar) {
      c.asarUnpack = mergeAsarUnpack(c.asarUnpack, c.asar.unpackDir)
      delete c.asar.unpackDir
      changes.push({ key: "asar.unpackDir", description: "moved asar.unpackDir → asarUnpack" })
    }
    if (Object.keys(c.asar).length === 0) {
      delete c.asar
    }
  }

  // ── 6. appImage.systemIntegration removed ────────────────────────────────
  if (c.appImage != null && "systemIntegration" in c.appImage) {
    delete c.appImage.systemIntegration
    changes.push({ key: "appImage.systemIntegration", description: "removed appImage.systemIntegration (handled automatically by AppImageLauncher in v27)" })
    if (Object.keys(c.appImage).length === 0) {
      delete c.appImage
    }
  }

  // ── 7. GithubOptions.vPrefixedTagName → tagNamePrefix ─────────────────────
  if (c.publish != null) {
    migratePublishEntries(c, "publish", changes, advisories)
  }
  // Also handle publish nested inside any platform/target section (mac, win, nsis, dmg, snap, …)
  for (const value of Object.values(c)) {
    if (isPlainObject(value) && value.publish != null) {
      migratePublishEntries(value, "publish", changes, advisories)
    }
  }
  // snapcraft.<base>.publish: accepted by the v26 and v27 schemas, though the snap target reads only snapcraft.publish
  if (isPlainObject(c.snapcraft)) {
    for (const base of ["core18", "core20", "core22", "core24"] as const) {
      const options = c.snapcraft[base]
      if (isPlainObject(options) && options.publish != null) {
        migratePublishEntries(options, "publish", changes, advisories)
      }
    }
  }

  // ── 8. snap → snapcraft restructuring ─────────────────────────────────────
  if ("snap" in c) {
    migrateSnap(c, changes, warnings)
  }

  // ── 9. helper-bundle-id → mac.helperBundleId ──────────────────────────────
  if ("helper-bundle-id" in c) {
    const mac: Record<string, any> = { ...(c.mac ?? {}) }
    if (!("helperBundleId" in mac)) {
      mac.helperBundleId = c["helper-bundle-id"]
    }
    delete c["helper-bundle-id"]
    c.mac = mac
    changes.push({ key: "helper-bundle-id", description: "moved helper-bundle-id → mac.helperBundleId" })
  }

  // ── 10. squirrelWindows.noMsi → squirrelWindows.msi (inverted) ────────────
  if (c.squirrelWindows != null && typeof c.squirrelWindows === "object" && "noMsi" in c.squirrelWindows) {
    const sq: Record<string, any> = c.squirrelWindows
    if (!("msi" in sq)) {
      sq.msi = !sq.noMsi
    }
    delete sq.noMsi
    changes.push({ key: "squirrelWindows.noMsi", description: "replaced squirrelWindows.noMsi → squirrelWindows.msi (inverted boolean)" })
  }

  // Kept keys are reported only after `modified` is computed: a key that is merely kept must not re-serialize the file
  // (dropping YAML/JSON5 comments) when nothing else changed. The build then rejects the key.
  const keptKeyWarnings: string[] = []

  // ── 10b. squirrelWindows.customSquirrelVendorDir removed (not auto-migrated) ──
  // The v27 replacement (a toolsets.squirrel ToolsetCustom bundle) needs a different directory layout, so the
  // key is left in place: the build then fails with a targeted message instead of silently switching the
  // vendored Squirrel binaries back to the default bundle.
  if (isPlainObject(c.squirrelWindows) && "customSquirrelVendorDir" in c.squirrelWindows) {
    keptKeyWarnings.push(
      "squirrelWindows.customSquirrelVendorDir was removed in v27 and cannot be migrated automatically. " +
        'Supply the custom bundle via toolsets.squirrel: { url: "file:///abs/path" } — the bundle must contain an electron-winstaller/vendor/ subtree ' +
        "(customSquirrelVendorDir pointed at the vendor files directly) — or remove the key to use the default Squirrel bundle."
    )
  }

  // ── 11. asar consolidation ───────────────────────────────────────────────
  // Move root-level asarUnpack / disableSanityCheckAsar / disableAsarIntegrity
  // into the asar object. In v26 these applied to every platform independently of `asar`; in v27 they live
  // inside it, and a platform-level `asar` replaces the root one wholesale — so capture them first for step 11b.
  const rootAsarValue = c.asar
  const rootFlatAsar: Record<string, any> = {}
  if ("asarUnpack" in c) {
    rootFlatAsar.unpack = c.asarUnpack
  }
  if ("disableSanityCheckAsar" in c) {
    rootFlatAsar.disableSanityCheck = c.disableSanityCheckAsar
  }
  if ("disableAsarIntegrity" in c) {
    rootFlatAsar.disableIntegrity = c.disableAsarIntegrity
  }
  if (c.asar === false) {
    // No effect on the root build; step 11b still carries them into any platform that re-enables asar.
    for (const key of ["asarUnpack", "disableSanityCheckAsar", "disableAsarIntegrity"] as const) {
      if (key in c) {
        delete c[key]
        changes.push({ key, description: `removed ${key} (no effect with asar: false)` })
      }
    }
  } else {
    const asarSub: Record<string, any> = typeof c.asar === "object" && c.asar != null ? { ...c.asar } : {}
    if ("asarUnpack" in c) {
      asarSub.unpack = mergeAsarUnpack(asarSub.unpack, c.asarUnpack)
      delete c.asarUnpack
      changes.push({ key: "asarUnpack", description: "moved asarUnpack → asar.unpack" })
    }
    if ("disableSanityCheckAsar" in c) {
      asarSub.disableSanityCheck = c.disableSanityCheckAsar
      delete c.disableSanityCheckAsar
      changes.push({ key: "disableSanityCheckAsar", description: "moved disableSanityCheckAsar → asar.disableSanityCheck" })
    }
    if ("disableAsarIntegrity" in c) {
      asarSub.disableIntegrity = c.disableAsarIntegrity
      delete c.disableAsarIntegrity
      changes.push({ key: "disableAsarIntegrity", description: "moved disableAsarIntegrity → asar.disableIntegrity" })
    }
    if (c.asar === true) {
      if (Object.keys(asarSub).length > 0) {
        c.asar = asarSub
        changes.push({ key: "asar", description: `replaced asar: true with an asar object carrying ${Object.keys(asarSub).join(", ")}` })
      } else {
        delete c.asar
        changes.push({ key: "asar", description: "removed redundant asar: true (asar is enabled by default; the explicit `true` is not needed)", validInV27: true })
      }
    } else if (Object.keys(asarSub).length > 0) {
      c.asar = asarSub
    }
  }

  // ── 11b. platform-level asar ──────────────────────────────────────────────
  for (const platform of ASAR_PLATFORM_KEYS) {
    if (isPlainObject(c[platform])) {
      migratePlatformAsar(c, platform, rootAsarValue, rootFlatAsar, changes)
    }
  }

  // ── 12. win.sign unification ───────────────────────────────────────────────
  // win.signtoolOptions → win.sign: { type: "signtool", … }
  // win.azureSignOptions → win.sign: { type: "azure", … }  (extra keys → additionalMetadata)
  // win.signAndEditExecutable / win.signExecutable removed
  if (c.win != null && typeof c.win === "object") {
    const win: Record<string, any> = c.win

    // null meant "not configured" in v26; the v27 schema has neither key
    for (const key of ["signtoolOptions", "azureSignOptions"] as const) {
      if (win[key] === null) {
        delete win[key]
        changes.push({ key: `win.${key}`, description: `removed win.${key}: null (the key was removed in v27)` })
      }
    }

    // Remove defunct flags — signAndEditExecutable/signExecutable no longer exist in v27. Either one set to
    // false skipped ALL signing in v26, so both map to win.sign: false (signAndEditExecutable also skipped
    // resource editing, which always runs in v27 — that part has no equivalent).
    const signingDisabled = win.signExecutable === false || win.signAndEditExecutable === false
    if ("signAndEditExecutable" in win) {
      const val = win.signAndEditExecutable
      delete win.signAndEditExecutable
      if (val === false) {
        warnings.push(
          "win.signAndEditExecutable: false skipped both resource editing and signing. " +
            "Resource editing always runs and win.sign: false skips signing; no option skips resource editing — apply resources manually if needed. " +
            "See https://www.electron.build/docs/migration/v27-config-changes#winsignexecutable-winsignandeditexecutable-removed"
        )
      }
      changes.push({ key: "win.signAndEditExecutable", description: "removed win.signAndEditExecutable (resource editing always runs in v27)" })
    }
    if ("signExecutable" in win) {
      delete win.signExecutable
      changes.push({ key: "win.signExecutable", description: "removed win.signExecutable (signing is enabled by default when credentials are available)" })
    }
    if (signingDisabled && win.sign == null) {
      win.sign = false
      changes.push({ key: "win.sign", description: "set win.sign: false (signExecutable/signAndEditExecutable: false disabled signing; resource editing runs)" })
    }

    if (win.sign === false && (win.azureSignOptions != null || win.signtoolOptions != null)) {
      // Signing was switched off, so the legacy options never applied. Only their key names are reported —
      // the values can hold certificate passwords.
      const dropped = (["signtoolOptions", "azureSignOptions"] as const).filter(k => win[k] != null)
      for (const k of dropped) {
        delete win[k]
        changes.push({ key: `win.${k}`, description: `removed win.${k} (signing is disabled with win.sign: false)` })
      }
      warnings.push(
        `win.sign is false (signing disabled), so [${dropped.map(k => `win.${k}`).join(", ")}] had no effect and ${dropped.length === 1 ? "was" : "were"} removed. ` +
          'To sign in v27, replace win.sign: false with win.sign: { type: "signtool" | "azure", … } carrying those options.'
      )
    }

    const hasAzure = win.azureSignOptions != null
    const hasSigntool = win.signtoolOptions != null

    if (hasAzure || hasSigntool) {
      const signAlreadySet = "sign" in win && win.sign !== null && win.sign !== undefined

      if (signAlreadySet) {
        keptKeyWarnings.push(
          "win.sign is already set alongside " +
            (hasAzure ? "win.azureSignOptions" : "win.signtoolOptions") +
            ". Remove the legacy key manually after verifying win.sign is correct."
        )
      } else {
        if (hasAzure && hasSigntool) {
          warnings.push(
            "Both win.azureSignOptions and win.signtoolOptions are set. " +
              "win.signtoolOptions will be dropped and win.azureSignOptions will be migrated to win.sign: { type: 'azure', … } (Azure took priority in v26). " +
              "Verify the migrated win.sign block is correct for your project."
          )
          delete win.signtoolOptions
        }

        if (hasAzure) {
          const azure: Record<string, any> = { ...win.azureSignOptions }
          delete win.azureSignOptions

          // Move extra (untyped) keys into additionalMetadata, which takes strings. v26 typed them as string | null and validated with ajv
          // coerceTypes, which turned false and 0 into null and true and other numbers into their string; it left null out of the
          // Invoke-TrustedSigning command.
          const extra: Record<string, string> = {}
          for (const [k, v] of Object.entries(azure)) {
            if (AZURE_KNOWN_FIELDS.has(k)) {
              continue
            }
            if (v == null || v === false || v === 0) {
              delete azure[k]
              changes.push({ key: `win.azureSignOptions.${k}`, description: `removed win.azureSignOptions.${k}: ${String(v)} (v26 left it out of the signing command)` })
            } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              extra[k] = String(v)
              delete azure[k]
            } else {
              warnings.push(
                `win.azureSignOptions.${k} is not a string; win.sign.additionalMetadata takes string values, so set it there by hand. ` +
                  "See https://www.electron.build/docs/migration/v27-config-changes#windows-signing-winsign"
              )
            }
          }
          if (Object.keys(extra).length > 0) {
            azure.additionalMetadata = { ...(azure.additionalMetadata ?? {}), ...extra }
            changes.push({
              key: "win.azureSignOptions",
              description: `moved extra keys [${Object.keys(extra).join(", ")}] into win.sign.additionalMetadata`,
            })
          }

          win.sign = { ...azure, type: "azure" }
          changes.push({ key: "win.azureSignOptions", description: 'moved win.azureSignOptions → win.sign: { type: "azure", … }' })
        } else {
          const signtool: Record<string, any> = { ...win.signtoolOptions }
          delete win.signtoolOptions
          win.sign = { ...signtool, type: "signtool" }
          changes.push({ key: "win.signtoolOptions", description: 'moved win.signtoolOptions → win.sign: { type: "signtool", … }' })
        }
      }
    }
  }

  // ── 13. mac/mas/masDev signing + universal consolidation ──────────────────
  // Signing fields (incl. identity) move into `sign`; mergeASARs/singleArchFiles/x64ArchFiles into `universal`.
  // A masDev that sets an identity and inherits a custom mac.sign through a mas without a sign was signed with that signer in v26, also when mas
  // set identity: null (masDev's identity replaced it), so mas keeps that identity: null in place, with the warning: a mas.sign object would
  // replace the signer for masDev.
  const macSign = isPlainObject(c.mac) ? c.mac.sign : undefined
  const masPassesSignerToMasDev =
    (typeof macSign === "string" || typeof macSign === "function") &&
    isPlainObject(c.mas) &&
    c.mas.sign === undefined &&
    isPlainObject(c.masDev) &&
    c.masDev.sign === undefined &&
    c.masDev.identity != null
  for (const platform of ["mac", "mas", "masDev"] as const) {
    if (c[platform] != null && typeof c[platform] === "object") {
      // a section without a `sign` of its own inherits the nearest one the build cascades into it: mac → mas → masDev. The sections before it are
      // migrated, so masDev inherits the sign object that mas gets, also the empty one that replaces a bare mas.sign: null next to a custom mac.sign.
      const parent = (platform === "masDev" ? ["mas", "mac"] : platform === "mas" ? ["mac"] : []).find(p => isPlainObject(c[p]) && c[p].sign !== undefined)
      const parentSign = parent == null ? undefined : c[parent].sign
      const inheritedCustomSigner = typeof parentSign === "string" || typeof parentSign === "function" ? parent : undefined
      migrateMacSigning(c[platform], platform, inheritedCustomSigner, platform === "mas" && masPassesSignerToMasDev, changes, keptKeyWarnings)
      migrateMacUniversal(c[platform], platform, changes)
    }
  }

  // ── 14. electronDownload → electronGet ────────────────────────────────────
  if ("electronDownload" in c) {
    migrateElectronDownload(c, "electronDownload", changes, warnings)
  } else if (isPlainObject(c.electronGet) && Object.keys(c.electronGet).some(isLegacyElectronDownloadKey)) {
    // A hand-renamed `electronGet` that still carries the v26 shape.
    migrateElectronDownload(c, "electronGet", changes, warnings)
  }

  // ── 15. toolsets ──────────────────────────────────────────────────────────
  if (isPlainObject(c.toolsets)) {
    migrateToolsets(c.toolsets, changes, advisories)
  }

  // ── 16. files / extraResources / extraFiles → fileOptions (root + platform configs) ──
  migrateFileOptions(c, "", changes, warnings, keptKeyWarnings)
  for (const platform of ALL_PLATFORM_KEYS) {
    if (isPlainObject(c[platform])) {
      migrateFileOptions(c[platform], `${platform}.`, changes, warnings, keptKeyWarnings)
    }
  }

  // ── 16b. includePdb → fileOptions.excludedExts (root only) ─────────────────
  // After step 16, so the excluded extensions join the fileOptions the flat keys moved into.
  migrateIncludePdb(c, changes, keptKeyWarnings)

  // Advisories (not config changes): v27 runtime defaults and behavior changes that a config rewrite cannot address.
  if (detectTarget(c, "win", ["nsis-web"])) {
    advisories.push(NSIS_WEB_ADVISORY)
  }
  if (detectDefaultMacEntitlements(c, ["mac"])) {
    advisories.push(MAC_ENTITLEMENTS_ADVISORY)
  }
  if (detectDefaultMacEntitlements(c, ["mas", "masDev"])) {
    advisories.push(MAS_ENTITLEMENTS_ADVISORY)
  }
  if (c.nsis?.perMachine === true || c.nsisWeb?.perMachine === true) {
    advisories.push(NSIS_PER_MACHINE_UPDATE_ADVISORY)
  }
  if (detectSignHookWithoutPublisherName(c)) {
    advisories.push(WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY)
  }
  if (detectPublisherNameWithoutDn(c)) {
    advisories.push(WIN_PUBLISHER_NAME_DN_ADVISORY)
  }
  if (detectMissingPublisherName(c)) {
    advisories.push(WIN_MISSING_PUBLISHER_NAME_ADVISORY)
  }
  if (detectGenericFeedQuery(c)) {
    advisories.push(FEED_QUERY_ADVISORY)
  }
  if ([c, ...Object.values(c)].some(section => isPlainObject(section) && asArray(section.publish).some(isInsecureFeedEntry))) {
    advisories.push(INSECURE_FEED_ADVISORY)
  }
  const pdbPatterns = pdbFilesPatterns(c)
  if (pdbPatterns.length > 0) {
    advisories.push(pdbFilesPatternsAdvisory(pdbPatterns))
  }
  // the mas and mas-dev targets read the forceCodeSigning of their own section
  if (c.forceCodeSigning === true || ["mac", "mas", "masDev", "win", "linux"].some(platform => isPlainObject(c[platform]) && c[platform].forceCodeSigning === true)) {
    advisories.push(FORCE_CODE_SIGNING_ADVISORY)
  }
  if (isPlainObject(c.mac) && c.mac.notarize === true) {
    advisories.push(MAC_NOTARIZE_TRUE_ADVISORY)
  }

  // ── nsis/nsisWeb/portable customNsisBinary / customNsisResources removed ──
  migrateCustomNsis(c, changes, warnings, keptKeyWarnings)
  const modified = changes.length > 0 || warnings.length > 0
  warnings.push(...keptKeyWarnings)

  return { migrated: c, changes, warnings, advisories, modified }
}

/**
 * Moves the flat `files` / `extraResources` / `extraFiles` keys of `holder` (the root or a platform config) into its
 * `fileOptions`. A key also set in `fileOptions` is dropped: the build ignores the flat key then, so dropping it keeps
 * the build output unchanged.
 */
function migrateFileOptions(holder: Record<string, any>, prefix: string, changes: MigrationChange[], warnings: string[], keptKeyWarnings: string[]): void {
  const present = FILE_OPTION_KEYS.filter(key => key in holder)
  if (present.length === 0) {
    return
  }
  const existing = holder.fileOptions
  if (existing != null && !isPlainObject(existing)) {
    keptKeyWarnings.push(
      `${prefix}fileOptions is not an object; move ${present.map(key => prefix + key).join(", ")} into it manually (e.g. ${prefix}fileOptions: { files: [...] }).`
    )
    return
  }

  const fileOptions: Record<string, any> = { ...existing }
  for (const key of present) {
    const conflict = key in fileOptions
    if (conflict) {
      warnings.push(fileOptionsConflictWarning(prefix, key))
    } else {
      fileOptions[key] = holder[key]
    }
    changes.push(fileOptionsChange(prefix, key, conflict))
    delete holder[key]
  }
  holder.fileOptions = fileOptions
}

/** The change a flat `files` / `extraResources` / `extraFiles` key makes; shared with the JS/TS codemod. */
export function fileOptionsChange(prefix: string, key: string, conflict: boolean): MigrationChange {
  const nested = `${prefix}fileOptions.${key}`
  return { key: prefix + key, description: conflict ? `removed ${prefix}${key} (${nested} is also set and takes precedence)` : `moved ${prefix}${key} → ${nested}` }
}

/** Warning for a flat key removed because its `fileOptions` counterpart is also set; shared with the JS/TS codemod. */
export function fileOptionsConflictWarning(prefix: string, key: string): string {
  const flat = prefix + key
  const nested = `${prefix}fileOptions.${key}`
  return `${flat} and ${nested} are both set; the build uses ${nested} and ignores ${flat}, so ${flat} was removed. Move any patterns you still need into ${nested}.`
}

/** Descriptions of the change the root `includePdb` makes; shared with the JS/TS codemod. */
export const INCLUDE_PDB_CHANGES = {
  removed: "removed includePdb (.pdb files are excluded by default in v27)",
  created: 'moved includePdb: true → fileOptions.excludedExts: ["default", "!pdb"]',
  appended: 'moved includePdb: true → "!pdb" in fileOptions.excludedExts',
  unneeded: "removed includePdb (fileOptions.excludedExts already keeps .pdb files)",
  overridesParent:
    'moved includePdb: false → fileOptions.excludedExts: ["default"] (the v27 default, written out so that it keeps overriding an includePdb: true from another config layer, e.g. an extends parent)',
  listKeepsPdb: "removed includePdb (fileOptions.excludedExts is set and takes precedence; it keeps .pdb files)",
} as const

/**
 * True when a `files` pattern names `.pdb` files: it is not negated, and the longest excluded extension of its (brace-expanded) basename is
 * "pdb", e.g. `native/*.pdb` or `**\/*.{node,pdb}`. Shared with the JS/TS codemod.
 */
export function namesPdbFiles(pattern: string): boolean {
  return collectExplicitReincludes([pattern]).extensions.has("pdb")
}

/**
 * Advisory for the `files` patterns that name `.pdb` files (see {@link namesPdbFiles}), each with the key that sets it (`fileOptions.files`,
 * `win.fileOptions.files`, …): v26 excluded `.pdb` files whatever `files` said unless `includePdb` was true, while in v27 such a pattern
 * includes the `.pdb` files it matches, also for a config layer that extends this one (e.g. one migrated from `includePdb: false`). Shared
 * with the JS/TS codemod.
 */
export function pdbFilesPatternsAdvisory(patterns: ReadonlyArray<{ readonly key: string; readonly pattern: string }>): string {
  const listed = patterns.map(it => `${it.key} ${JSON.stringify(it.pattern)}`).join(", ")
  return (
    `files patterns that name .pdb files detected: ${listed}. In v27 such a pattern ships the .pdb files it matches (v26 excluded .pdb files whatever files said, ` +
    'unless includePdb was true), also in configs that extend this one. To keep them out, remove the pattern, or add a negation after it, such as "!native/*.pdb". ' +
    "See https://www.electron.build/docs/migration/v27-config-changes#includepdb-fileoptionsexcludedexts"
  )
}

/** Whether a FileSet `from` is the app directory (".", "./", "" and the like), which the build resolves against it; shared with the JS/TS codemod. */
export function isAppDirFrom(from: string): boolean {
  return path.posix.normalize(from.replace(/\\/g, "/")).replace(/\/+$/, "") === "."
}

/** The patterns of a `files` value (a pattern, a FileSet or a list of them) that apply to the app directory: the strings, and the `filter` of a FileSet without `from` or with a `from` that is the app directory. */
function appFilesPatterns(files: unknown): string[] {
  const entries = Array.isArray(files) ? files : files == null ? [] : [files]
  return entries.flatMap(entry => {
    if (typeof entry === "string") {
      return [entry]
    }
    if (!isPlainObject(entry) || (entry.from != null && !(typeof entry.from === "string" && isAppDirFrom(entry.from)))) {
      return []
    }
    const filter = typeof entry.filter === "string" ? [entry.filter] : Array.isArray(entry.filter) ? entry.filter : []
    return filter.filter((it: unknown): it is string => typeof it === "string")
  })
}

/** The root and platform `fileOptions.files` patterns of a migrated config that name `.pdb` files (see {@link pdbFilesPatternsAdvisory}). */
function pdbFilesPatterns(c: Record<string, any>): Array<{ key: string; pattern: string }> {
  const result: Array<{ key: string; pattern: string }> = []
  const holders: Array<[string, unknown]> = [["", c], ...ALL_PLATFORM_KEYS.map((platform): [string, unknown] => [`${platform}.`, c[platform]])]
  for (const [prefix, holder] of holders) {
    if (isPlainObject(holder) && isPlainObject(holder.fileOptions)) {
      for (const pattern of appFilesPatterns(holder.fileOptions.files).filter(namesPdbFiles)) {
        result.push({ key: `${prefix}fileOptions.files`, pattern })
      }
    }
  }
  return result
}

/** Warning for an `includePdb` that v26 rejected, which is left in place; shared with the JS/TS codemod. */
export const INCLUDE_PDB_NOT_BOOLEAN =
  'includePdb is not a boolean (v26 accepted true / false, "true" / "false", 1 / 0 and null), so it was left in place. The build excludes .pdb files by default: remove includePdb, or set fileOptions.excludedExts: ["default", "!pdb"] to keep them. ' +
  "See https://www.electron.build/docs/migration/v27-config-changes#includepdb-fileoptionsexcludedexts"

/**
 * The boolean v26 built with for an `includePdb` value: it validated the config with ajv `coerceTypes: true`, which turns "true" / 1 into
 * true and "false" / 0 / null into false, and rejects any other value (undefined here). Shared with the JS/TS codemod.
 */
export function v26IncludePdb(value: unknown): boolean | undefined {
  if (value === true || value === "true" || value === 1) {
    return true
  }
  if (value === false || value === "false" || value === 0 || value === null) {
    return false
  }
  return undefined
}

/** The manual step for an `includePdb` whose root `fileOptions.excludedExts` cannot be migrated; shared with the JS/TS codemod. */
export function includePdbManualStep(keepPdb: boolean): string {
  const step = keepPdb
    ? 'replace includePdb: true with fileOptions.excludedExts: ["default", "!pdb"] manually.'
    : 'replace includePdb: false with fileOptions.excludedExts: ["default"] manually (written out, it keeps overriding an includePdb: true from another config layer).'
  return `${step} See https://www.electron.build/docs/migration/v27-config-changes#includepdb-fileoptionsexcludedexts`
}

/** The change that adds "!pdb" to a platform-level `excludedExts` for `includePdb: true`; shared with the JS/TS codemod. */
export function platformExcludedExtsPdbChange(platform: string): MigrationChange {
  const key = `${platform}.fileOptions.excludedExts`
  return { key, description: `added "!pdb" to ${key} (includePdb: true; a platform-level excludedExts replaces the root one)` }
}

/**
 * True when an `excludedExts` list excludes `.pdb` files, resolved as the build does: it lists "default" or "pdb", and not "!pdb". A list without
 * "default" replaces the default extensions, so it keeps `.pdb` files, and a "!pdb" added to it would only make the build warn that the entry has
 * no effect. Unlike the build, an invalid entry is not rejected: the list is migrated as it is. Shared with the JS/TS codemod.
 */
export function excludesPdb(entries: ReadonlyArray<string>): boolean {
  const normalized = entries.map(it => (it.startsWith("!") ? `!${it.substring(1).replace(/^\./, "")}` : it.replace(/^\./, "")))
  return resolveDefaultKeywordList(normalized, DEFAULT_EXCLUDED_EXTENSIONS).result.includes("pdb")
}

/**
 * `includePdb: true` keeps `.pdb` files: it becomes `fileOptions.excludedExts: ["default", "!pdb"]` ("!pdb" is added to an existing root
 * list instead), and "!pdb" is added to each platform-level `fileOptions.excludedExts` too, since that list replaces the root one. A `false`
 * becomes `fileOptions.excludedExts: ["default"]`: the v27 default, written out because in v26 it overrode an `includePdb: true` of another
 * config layer (an `extends` parent, also an earlier entry of an `extends` list, or the config file for a programmatic `build({ config })`),
 * which no single file shows, and the list replaces such a layer's in the same way (an existing root list already does). Values are read as
 * v26 coerced them; one v26 rejected is left in place. A single-string `excludedExts` is a one-entry list, which becomes an array when
 * "!pdb" is added to it.
 */
function migrateIncludePdb(c: Record<string, any>, changes: MigrationChange[], keptKeyWarnings: string[]): void {
  if (!("includePdb" in c)) {
    return
  }
  const includePdb = v26IncludePdb(c.includePdb)
  if (includePdb == null) {
    keptKeyWarnings.push(INCLUDE_PDB_NOT_BOOLEAN)
    return
  }
  const fileOptions = c.fileOptions
  const list = isPlainObject(fileOptions) ? fileOptions.excludedExts : null
  if ((fileOptions != null && !isPlainObject(fileOptions)) || (list != null && !Array.isArray(list) && typeof list !== "string")) {
    const problem = isPlainObject(fileOptions) ? "fileOptions.excludedExts is not a string or an array" : "fileOptions is not an object"
    keptKeyWarnings.push(`${problem}; ${includePdbManualStep(includePdb)}`)
    // a platform list replaces the root one, so it gets "!pdb" whatever the root list is
    if (includePdb) {
      appendPdbToPlatformLists(c, changes)
    }
    return
  }

  delete c.includePdb
  if (!includePdb) {
    if (list == null) {
      c.fileOptions = { ...fileOptions, excludedExts: ["default"] }
      changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.overridesParent })
    } else {
      // the root list already replaces another layer's
      changes.push({ key: "includePdb", description: excludesPdb(excludedExtsEntries(list)) ? INCLUDE_PDB_CHANGES.removed : INCLUDE_PDB_CHANGES.listKeepsPdb })
    }
    return
  }
  if (list == null) {
    c.fileOptions = { ...fileOptions, excludedExts: ["default", "!pdb"] }
    changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.created })
  } else if (excludesPdb(excludedExtsEntries(list))) {
    fileOptions.excludedExts = withPdbRemoval(list)
    changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.appended })
  } else {
    changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.unneeded })
  }
  appendPdbToPlatformLists(c, changes)
}

/** For `includePdb: true`: adds "!pdb" to each platform-level `fileOptions.excludedExts` that excludes `.pdb` files, since it replaces the root list. */
function appendPdbToPlatformLists(c: Record<string, any>, changes: MigrationChange[]): void {
  for (const platform of ALL_PLATFORM_KEYS) {
    const platformFileOptions = c[platform]?.fileOptions
    const platformList = platformFileOptions?.excludedExts
    if ((Array.isArray(platformList) || typeof platformList === "string") && excludesPdb(excludedExtsEntries(platformList))) {
      platformFileOptions.excludedExts = withPdbRemoval(platformList)
      changes.push(platformExcludedExtsPdbChange(platform))
    }
  }
}

/** The string entries of an `excludedExts` list; a single string is a one-entry list. */
function excludedExtsEntries(list: string | Array<unknown>): string[] {
  return (typeof list === "string" ? [list] : list).filter((it: unknown): it is string => typeof it === "string")
}

/** An `excludedExts` list with "!pdb" appended; a single string becomes a list. */
function withPdbRemoval(list: string | Array<unknown>): Array<unknown> {
  return [...(typeof list === "string" ? [list] : list), "!pdb"]
}

/** The build-time guard's message for a removed key (`nsis.customNsisBinary`), reused for the keys migrate-schema leaves in place. */
export function legacyKeyMessage(fullPath: string): string {
  const option = RESOLVED_LEGACY_CONFIG_OPTIONS.find(o => o.fullPath === fullPath)
  if (option == null) {
    throw new Error(`no legacy config option for ${fullPath}`)
  }
  return formatLegacyOptionMessage(option)
}

/** Warning for a `portable.customNsisBinary.debugLogging` that migrate-schema drops. */
export const PORTABLE_DEBUG_LOGGING_DROPPED =
  "portable.customNsisBinary.debugLogging was dropped: it never had an effect on portable targets (the portable template does not enable NSIS logging), and v27 has no portable equivalent."

/**
 * `customNsisBinary.debugLogging` moves to `<section>.installerDebugLogging` (nsis / nsisWeb; dropped for portable), and an
 * emptied or null `customNsisBinary` / `customNsisResources` is removed. A custom bundle (url / checksum / version, or the resources
 * bundle) is never converted to `toolsets.nsis`: the bundle layout differs (it must carry the NSIS plugins), so the key is kept and reported.
 */
function migrateCustomNsis(c: Record<string, any>, changes: MigrationChange[], warnings: string[], keptKeyWarnings: string[]): void {
  for (const section of NSIS_CONFIG_KEYS) {
    const options = c[section]
    if (!isPlainObject(options)) {
      continue
    }
    const binaryPath = `${section}.customNsisBinary`
    const binary = options.customNsisBinary
    if (binary === null) {
      delete options.customNsisBinary
      changes.push({ key: binaryPath, description: `removed ${binaryPath}: null (the key was removed in v27)` })
    } else if (isPlainObject(binary)) {
      if ("debugLogging" in binary) {
        const debugLogging = binary.debugLogging
        delete binary.debugLogging
        if (section === "portable") {
          if (debugLogging != null) {
            warnings.push(PORTABLE_DEBUG_LOGGING_DROPPED)
          }
          changes.push({ key: `${binaryPath}.debugLogging`, description: `removed ${binaryPath}.debugLogging (no effect on portable targets)` })
        } else if (debugLogging != null && !("installerDebugLogging" in options)) {
          options.installerDebugLogging = debugLogging
          changes.push({ key: `${binaryPath}.debugLogging`, description: `moved ${binaryPath}.debugLogging → ${section}.installerDebugLogging` })
        } else {
          changes.push({ key: `${binaryPath}.debugLogging`, description: `removed ${binaryPath}.debugLogging` })
        }
      }
      if (Object.values(binary).every(v => v == null)) {
        delete options.customNsisBinary
        changes.push({ key: binaryPath, description: `removed ${binaryPath} (no custom bundle was set)` })
      } else {
        keptKeyWarnings.push(legacyKeyMessage(binaryPath))
      }
    } else if (binary !== undefined) {
      keptKeyWarnings.push(legacyKeyMessage(binaryPath))
    }

    const resourcesPath = `${section}.customNsisResources`
    if (options.customNsisResources === null) {
      delete options.customNsisResources
      changes.push({ key: resourcesPath, description: `removed ${resourcesPath}: null (the key was removed in v27)` })
    } else if (options.customNsisResources !== undefined) {
      keptKeyWarnings.push(legacyKeyMessage(resourcesPath))
    }
  }
}

/**
 * Moves macOS signing fields from a platform config (mac/mas/masDev) into the `sign` bag and
 * renames `signIgnore` → `sign.ignore`. In v26 `sign` was only a custom-signer (string path / module id),
 * so a non-object `sign` cannot absorb these options — that case is warned about, not clobbered.
 * A bare `sign: null` (v26 "no custom signer") is rewritten so it does not flip to v27's "skip signing" (see rewriteBareSignNull).
 * A mas / masDev section without a `sign` of its own that inherits a custom signer (`inheritedCustomSigner` names the section that sets it)
 * keeps its fields too, with a warning, since a `sign` object of its own would replace that signer for MAS builds; the nulls that mean "unset"
 * are removed as usual. A section that sets `identity: null` moves its fields into its `sign` as any other section does, since v26 skipped
 * signing it without calling the signer, unless `passesSignerToMasDev`: masDev sets an identity and inherits the custom signer through this
 * mas section.
 */
function migrateMacSigning(
  platform: Record<string, any>,
  name: string,
  inheritedCustomSigner: string | undefined,
  passesSignerToMasDev: boolean,
  changes: MigrationChange[],
  keptKeyWarnings: string[]
) {
  const present = MAC_SIGN_FIELDS.filter(f => f in platform)
  const hasSignIgnore = "signIgnore" in platform
  const existingSign = platform.sign
  const signIsCustom = typeof existingSign === "string" || typeof existingSign === "function"

  // Removed outright, not moved: ElectronSignOptions omits these and the schema rejects them, so
  // relocating them under `sign` would emit a config that fails validation on the next build.
  for (const field of MAC_SIGN_REMOVED_FIELDS) {
    if (field in platform) {
      delete platform[field]
      changes.push({ key: `${name}.${field}`, description: `removed ${name}.${field} (@electron/osx-sign 2.x dropped the spctl --assess step; there is no ${name}.sign.${field})` })
    }
  }

  if (present.length === 0 && !hasSignIgnore) {
    // Only thing to fix is a semantically-flipped bare null
    if (existingSign === null) {
      rewriteBareSignNull(platform, name, inheritedCustomSigner, changes)
    }
    return
  }

  const fields = [...present, ...(hasSignIgnore ? ["signIgnore"] : [])]
  if (signIsCustom) {
    keptKeyWarnings.push(customSignerOptionsWarning(name, fields))
    return
  }
  // identity: null skips signing whichever signer is set (v26 returned before calling the signer), so the sign object it moves into, with the
  // other fields of the section, replaces no signer that runs, unless masDev inherits the custom signer through this section. In a section
  // without identity: null, a null that means "unset" is removed, and any other field lands in a sign object, which replaces the inherited custom signer.
  const setsSignOption = platform.identity === null ? passesSignerToMasDev : fields.some(f => platform[f] !== null || !MAC_NULL_MEANS_UNSET_FIELDS.has(f))
  if (existingSign === undefined && inheritedCustomSigner != null && setsSignOption) {
    // the nulls that mean "unset" are removed as usual; the other fields are left for the user
    const kept = fields.filter(f => !dropNullField(platform, f, name, changes))
    keptKeyWarnings.push(inheritedCustomSignerWarning(inheritedCustomSigner, name, kept))
    return
  }

  // existingSign is null/undefined or already an object → build the merged options bag
  const signObj: Record<string, any> = existingSign != null && typeof existingSign === "object" ? { ...existingSign } : {}
  for (const f of present) {
    if (dropNullField(platform, f, name, changes)) {
      continue
    }
    signObj[f] = platform[f]
    delete platform[f]
    changes.push({ key: `${name}.${f}`, description: `moved ${name}.${f} → ${name}.sign.${f}` })
  }
  if (hasSignIgnore && !dropNullField(platform, "signIgnore", name, changes)) {
    signObj.ignore = platform.signIgnore
    delete platform.signIgnore
    changes.push({ key: `${name}.signIgnore`, description: `renamed ${name}.signIgnore → ${name}.sign.ignore` })
  }
  if (Object.keys(signObj).length > 0 || existingSign != null) {
    platform.sign = signObj
  } else if (existingSign === null) {
    // every moved field was a dropped null, which leaves the bare `sign: null`
    rewriteBareSignNull(platform, name, inheritedCustomSigner, changes)
  }
}

/**
 * Rewrites a bare `sign: null`, which v26 read as "no custom signer" and v27 reads as "skip signing". It is removed, so the section is signed
 * as configured; in a mas / masDev section that would inherit a custom signer, it becomes an empty `sign` object, which replaces that signer
 * with the standard one, as the null did in v26.
 */
function rewriteBareSignNull(platform: Record<string, any>, name: string, inheritedCustomSigner: string | undefined, changes: MigrationChange[]): void {
  if (inheritedCustomSigner == null) {
    delete platform.sign
  } else {
    platform.sign = {}
  }
  changes.push(bareSignNullChange(name, inheritedCustomSigner))
}

/** The change for a bare `sign: null` of the section `name` that rewriteBareSignNull removes, or replaces next to an inherited custom signer; shared with the JS/TS codemod. */
export function bareSignNullChange(name: string, inheritedCustomSigner: string | undefined): MigrationChange {
  if (inheritedCustomSigner == null) {
    return { key: `${name}.sign`, description: `removed ${name}.sign: null (sign: null skips signing; without it the app is signed as configured)`, validInV27: true }
  }
  return {
    key: `${name}.sign`,
    description:
      `replaced ${name}.sign: null with ${name}.sign: {} (in v26, sign: null replaced the custom signer of ${inheritedCustomSigner}.sign with the standard signer, ` +
      "as an empty sign object does in v27; sign: null skips signing)",
    validInV27: true,
  }
}

/** The warning for the signing fields `fields` that the section `name` sets next to its own custom signer; shared with the JS/TS codemod. */
export function customSignerOptionsWarning(name: string, fields: ReadonlyArray<string>): string {
  return (
    `${name}.sign is a custom signing function/path, which cannot hold options. Move [${fields.join(", ")}] into an ElectronSignOptions object manually, or keep the custom signer and drop them. ` +
    "See https://www.electron.build/docs/migration/v27-config-changes#macos-signing-macsign"
  )
}

/**
 * The warning for the signing fields `fields` that the mas / masDev section `name` sets next to the custom signer of `<inheritedCustomSigner>.sign`,
 * which it inherits; shared with the JS/TS codemod.
 */
export function inheritedCustomSignerWarning(inheritedCustomSigner: string, name: string, fields: ReadonlyArray<string>): string {
  return (
    `${inheritedCustomSigner}.sign is a custom signer and ${name} sets [${fields.join(", ")}]: a ${name}.sign object replaces the custom signer for MAS builds. ` +
    `Keep the custom signer and drop the fields, or move them into a ${name}.sign object. ` +
    "See https://www.electron.build/docs/migration/v27-config-changes#macos-signing-macsign"
  )
}

/** Drops a v26 `null` ("unset") for a field whose v27 type has no null branch. Returns true when dropped. */
function dropNullField(platform: Record<string, any>, field: string, name: string, changes: MigrationChange[]): boolean {
  if (platform[field] !== null || !MAC_NULL_MEANS_UNSET_FIELDS.has(field)) {
    return false
  }
  delete platform[field]
  changes.push({ key: `${name}.${field}`, description: `removed ${name}.${field}: null (null meant "unset" in v26; the v27 option does not accept null)` })
  return true
}

/** Moves universal-build fields from a platform config into the `universal` bag. */
function migrateMacUniversal(platform: Record<string, any>, name: string, changes: MigrationChange[]) {
  const present = MAC_UNIVERSAL_FIELDS.filter(f => f in platform)
  if (present.length === 0) {
    return
  }
  const universalObj: Record<string, any> = platform.universal != null && typeof platform.universal === "object" ? { ...platform.universal } : {}
  for (const f of present) {
    if (dropNullField(platform, f, name, changes)) {
      continue
    }
    universalObj[f] = platform[f]
    delete platform[f]
    changes.push({ key: `${name}.${f}`, description: `moved ${name}.${f} → ${name}.universal.${f}` })
  }
  if (Object.keys(universalObj).length > 0 || platform.universal != null) {
    platform.universal = universalObj
  }
}

/**
 * Moves a platform-level `asarUnpack` into that platform's `asar` object.
 *
 * v26 concatenated root and platform `asarUnpack` and always applied the root `disableSanityCheckAsar` /
 * `disableAsarIntegrity`, whatever the platform's `asar` was. v27 keeps all three inside `asar`, and a
 * platform-level `asar` replaces the root one entirely — so a platform that overrides `asar` (or gains one
 * here) gets the root values folded in to keep the v26 result.
 */
function migratePlatformAsar(c: Record<string, any>, name: string, rootAsarValue: any, rootFlatAsar: Record<string, any>, changes: MigrationChange[]) {
  const platform: Record<string, any> = c[name]
  const hasUnpack = "asarUnpack" in platform
  const own = platform.asar

  if (own == null) {
    // Inherits the root asar — only needs an override of its own to carry a platform asarUnpack.
    if (!hasUnpack) {
      return
    }
    if (rootAsarValue === false) {
      delete platform.asarUnpack
      changes.push({ key: `${name}.asarUnpack`, description: `removed ${name}.asarUnpack (no effect with asar: false)` })
      return
    }
    const next: Record<string, any> = isPlainObject(c.asar) ? { ...c.asar } : {}
    next.unpack = mergeAsarUnpack(next.unpack, platform.asarUnpack)
    platform.asar = next
    delete platform.asarUnpack
    changes.push({
      key: `${name}.asarUnpack`,
      description: `moved ${name}.asarUnpack → ${name}.asar.unpack (merged with the root asar options, since a platform-level asar replaces the root one)`,
    })
    return
  }

  if (own === false) {
    if (hasUnpack) {
      delete platform.asarUnpack
      changes.push({ key: `${name}.asarUnpack`, description: `removed ${name}.asarUnpack (no effect with ${name}.asar: false)` })
    }
    return
  }

  // own is true or an AsarOptions object: fold the v26 root-level options (and the platform asarUnpack) into it.
  const next: Record<string, any> = isPlainObject(own) ? { ...own } : {}
  const folded: string[] = []
  if (rootFlatAsar.unpack != null || hasUnpack) {
    // v26 order: root patterns first, then the platform's own.
    let unpack: string | string[] | undefined = undefined
    for (const it of [rootFlatAsar.unpack, next.unpack, hasUnpack ? platform.asarUnpack : undefined]) {
      if (it != null) {
        unpack = mergeAsarUnpack(unpack, it)
      }
    }
    if (unpack !== undefined) {
      next.unpack = unpack
      folded.push("unpack")
    }
  }
  for (const key of ["disableSanityCheck", "disableIntegrity"] as const) {
    if (key in rootFlatAsar && !(key in next)) {
      next[key] = rootFlatAsar[key]
      folded.push(key)
    }
  }
  if (hasUnpack) {
    delete platform.asarUnpack
  }
  if (folded.length === 0) {
    return
  }
  platform.asar = next
  changes.push({
    key: hasUnpack ? `${name}.asarUnpack` : `${name}.asar`,
    description: `folded ${folded.map(k => `asar.${k}`).join(", ")} into ${name}.asar (a platform-level asar replaces the root one in v27, so the v26 root-level values are copied)`,
  })
}

/** `toolsets.appimage` pins whose bundle is no longer published, and the pin migrate-schema rewrites each to. */
export const RETIRED_APPIMAGE_PINS: ReadonlyMap<string, { readonly replacement: string; readonly reason: string }> = new Map([
  ["1.0.2", { replacement: "1.0.3", reason: "1.0.2 is not offered; 1.0.3 is the same runtime with the #9598 fix" }],
  ["1.2.0", { replacement: "1.2.1", reason: "1.2.0 was withdrawn for missing license files; 1.2.1 is its license-corrected re-release" }],
])

/** The change note for rewriting the retired `toolsets.appimage` pin `pin`. */
export function retiredAppImagePinDescription(pin: string, retired: { readonly replacement: string; readonly reason: string }): string {
  return `replaced toolsets.appimage: "${pin}" with "${retired.replacement}" (${retired.reason})`
}

/** The change note for removing `toolsets.linuxToolsMac`; shared with the JS/TS codemod. */
export const LINUX_TOOLS_MAC_REMOVED = "removed toolsets.linuxToolsMac (replaced by toolsets.archive in v27)"

/** The change note for removing `toolsets.<key>: null`; shared with the JS/TS codemod. */
export function toolsetNullRemovedDescription(key: string): string {
  // "latest" of wine is the host Wine; only these toolsets have a "0.0.0" legacy bundle
  const latest = key === "wine" ? 'the host Wine ("system"), which a macOS build of a Windows target needs installed' : "the newest bundle"
  const legacyPin = ["appimage", "nsis", "winCodeSign", "wine", "wix"].includes(key) ? ' — pin "0.0.0" to keep the legacy bundle' : ""
  return `removed toolsets.${key}: null (null is rejected; unset resolves to "latest": ${latest}${legacyPin})`
}

// Advisory surfaced when toolsets.linuxToolsMac (27.0.0-alpha.0 to alpha.14) is removed: toolsets.archive replaces its bundle, with other versions and
// another bundle layout, so the value is not carried over. Shared with the JS/TS codemod.
export const LINUX_TOOLS_MAC_ADVISORY =
  "toolsets.linuxToolsMac detected. toolsets.archive replaces the linux-tools-mac bundle on macOS and Linux (unset, it resolves to the newest archive bundle), " +
  "with other versions and another bundle layout, so toolsets.linuxToolsMac is removed, not renamed. " +
  'To pin a version, use a custom bundle with the archive bin/ layout, or use the host\'s tools ("system"), set toolsets.archive. ' +
  "See https://www.electron.build/docs/migration/v27-config-changes#toolsetslinuxtoolsmac-replaced-by-toolsetsarchive"

/**
 * Removes `toolsets.linuxToolsMac` (replaced by `toolsets.archive`) and `null` toolset values (rejected by the v27 schema), and remaps pins to
 * bundles that are no longer published.
 */
function migrateToolsets(toolsets: Record<string, any>, changes: MigrationChange[], advisories: string[]) {
  // Whatever its value, also null: there is no linuxToolsMac to pin, so it does not get the null note below.
  if ("linuxToolsMac" in toolsets) {
    delete toolsets.linuxToolsMac
    changes.push({ key: "toolsets.linuxToolsMac", description: LINUX_TOOLS_MAC_REMOVED })
    advisories.push(LINUX_TOOLS_MAC_ADVISORY)
  }
  for (const [key, value] of Object.entries(toolsets)) {
    // toolsets.executables is not a bundle, and null is valid for it (the default locations)
    if (value === null && key !== "executables") {
      delete toolsets[key]
      changes.push({ key: `toolsets.${key}`, description: toolsetNullRemovedDescription(key) })
    }
  }
  const retired = typeof toolsets.appimage === "string" ? RETIRED_APPIMAGE_PINS.get(toolsets.appimage) : undefined
  if (retired != null) {
    changes.push({ key: "toolsets.appimage", description: retiredAppImagePinDescription(toolsets.appimage, retired) })
    toolsets.appimage = retired.replacement
  }
}

/** What replaces the electronDownload options electronGet has no key for; shared with the JS/TS codemod. */
export const ELECTRON_DOWNLOAD_DROPPED_REPLACEMENTS =
  "For customDir / customFilename (the directory and the file name of the download URL, by default v<version> and electron-v<version>-<platform>-<arch>.zip), " +
  "set the ELECTRON_CUSTOM_DIR / ELECTRON_CUSTOM_FILENAME environment variables, which @electron/get reads, or stage Electron with electronDist. " +
  "Electron downloads are cached in @electron/get's cache directory (cache has no equivalent); ELECTRON_DOWNLOAD_CACHE_MODE=2 downloads again (force). " +
  "strictSSL, platform, arch and version have no equivalent."

/** The warning for the electronDownload options `dropped`, which electronGet has no key for; shared with the JS/TS codemod. */
export function electronDownloadDroppedWarning(dropped: ReadonlyArray<string>): string {
  return (
    `electronGet (formerly electronDownload) dropped [${dropped.join(", ")}]: electronGet has no key for ${dropped.length === 1 ? "it" : "them"}. ` +
    `${ELECTRON_DOWNLOAD_DROPPED_REPLACEMENTS} See https://www.electron.build/docs/migration/v27-config-changes#electrondownload-electronget`
  )
}

/**
 * Renames `electronDownload` → `electronGet` and reshapes it to ElectronGetOptions.
 * `mirror` → `mirrorOptions.mirror`, `isVerifyChecksum: false` → `unsafelyDisableChecksums: true`.
 * Fields that ElectronGetOptions has no key for are dropped with a warning that names what replaces them.
 */
function migrateElectronDownload(c: Record<string, any>, sourceKey: "electronDownload" | "electronGet", changes: MigrationChange[], warnings: string[]) {
  const old = c[sourceKey]
  delete c[sourceKey]

  if (old == null || typeof old !== "object") {
    changes.push({ key: "electronDownload", description: "renamed electronDownload → electronGet" })
    if (old != null && c.electronGet == null) {
      c.electronGet = old
    }
    return
  }

  const next: Record<string, any> = {}
  if ("mirror" in old && old.mirror != null) {
    next.mirrorOptions = { ...(next.mirrorOptions ?? {}), mirror: old.mirror }
  }
  if (old.isVerifyChecksum === false) {
    next.unsafelyDisableChecksums = true
  }
  // Carry over any already-valid ElectronGetOptions fields (mirrorOptions, unsafelyDisableChecksums, force, etc.)
  for (const [k, v] of Object.entries(old)) {
    if (k !== "mirror" && k !== "isVerifyChecksum" && !ELECTRON_DOWNLOAD_DROPPED.includes(k as any)) {
      next[k] = v
    }
  }

  const dropped = ELECTRON_DOWNLOAD_DROPPED.filter(k => k in old)
  if (dropped.length > 0) {
    warnings.push(electronDownloadDroppedWarning(dropped))
  }

  // An electronGet that already exists is the v27 intent: fold the legacy values in underneath it, never over it.
  const existing = sourceKey === "electronDownload" && isPlainObject(c.electronGet) ? c.electronGet : null
  if (existing != null) {
    const conflicts: string[] = []
    let mergedMirrorOptions: Record<string, any> | undefined
    for (const [k, v] of Object.entries(next)) {
      if (k === "mirrorOptions" && isPlainObject(v) && isPlainObject(existing.mirrorOptions)) {
        const own = existing.mirrorOptions
        conflicts.push(
          ...Object.keys(v)
            .filter(m => m in own && JSON.stringify(own[m]) !== JSON.stringify(v[m]))
            .map(m => `mirrorOptions.${m}`)
        )
        mergedMirrorOptions = { ...v, ...own }
      } else if (k in existing && JSON.stringify(existing[k]) !== JSON.stringify(v)) {
        conflicts.push(k)
      }
    }
    Object.assign(next, existing, mergedMirrorOptions != null ? { mirrorOptions: mergedMirrorOptions } : {})
    if (conflicts.length > 0) {
      warnings.push(
        `Both electronDownload and electronGet set [${conflicts.join(", ")}]; kept the existing electronGet values and dropped the electronDownload ones. Verify the merged electronGet.`
      )
    }
  }

  c.electronGet = next
  changes.push({
    key: sourceKey,
    description:
      sourceKey === "electronDownload"
        ? "renamed electronDownload → electronGet (mirror → mirrorOptions.mirror; isVerifyChecksum → unsafelyDisableChecksums)"
        : "reshaped electronGet to the v27 options (mirror → mirrorOptions.mirror; isVerifyChecksum → unsafelyDisableChecksums)",
  })
}

/** Keys of the v26 `electronDownload` shape that are not valid v27 `electronGet` keys. */
export function isLegacyElectronDownloadKey(key: string): boolean {
  return key === "mirror" || key === "isVerifyChecksum" || (ELECTRON_DOWNLOAD_DROPPED as readonly string[]).includes(key)
}

function mergeAsarUnpack(existing: string | string[] | undefined, incoming: string | string[]): string | string[] {
  if (existing == null) {
    return incoming
  }
  const arr = (Array.isArray(existing) ? existing : [existing]).concat(Array.isArray(incoming) ? incoming : [incoming])
  return arr.length === 1 ? arr[0] : arr
}

function migratePublishEntries(parent: Record<string, any>, key: string, changes: MigrationChange[], advisories: string[]) {
  const entries: any[] = Array.isArray(parent[key]) ? parent[key] : [parent[key]]
  let changed = false
  for (const entry of entries) {
    if (entry == null || entry.provider !== "github") {
      continue
    }
    if ("vPrefixedTagName" in entry) {
      // v26 githubTagPrefix(): a non-empty tagNamePrefix won; otherwise vPrefixedTagName (default true) chose "v" or "".
      entry.tagNamePrefix = entry.tagNamePrefix ? entry.tagNamePrefix : entry.vPrefixedTagName === false ? "" : "v"
      delete entry.vPrefixedTagName
      changed = true
    } else if (entry.tagNamePrefix === "" && !advisories.includes(GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY)) {
      // v26 ignored an empty tagNamePrefix and tagged "v1.2.3"; v27 tags "1.2.3". It is left as it is, so a second run keeps the empty
      // prefix that a vPrefixedTagName: false migrates to.
      advisories.push(GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY)
    }
    // GitLab keeps vPrefixedTagName in v27 — it remains in the type, scheme, and runtime
    // (gitlabPublisher honors it) and has no tagNamePrefix equivalent, so leave it untouched.
  }
  if (changed) {
    changes.push({ key: `${key}[].vPrefixedTagName`, description: "replaced vPrefixedTagName with tagNamePrefix on GitHub publish entries" })
  }
}

// snap bases recognized by the v27 snapcraft config. A base: custom snap builds from the pass-through snapcraft.custom.yaml (the path of a
// snapcraft.yaml, or the yaml as an object), which the v26 snap options do not give, so migrateSnap moves such a snap to snapcraft unchanged.
export const SNAP_BASES = new Set(["core18", "core20", "core22", "core24", "custom"])

/**
 * Migrates the removed flat `snap` config into the v27 `snapcraft` shape:
 *   { snapcraft: { base, artifactName, publish, [base]: { ...rest } } }
 * `artifactName` and `publish` stay on `snapcraft`, where the snap target reads them. When no `base` is present, defaults to "core20"
 * (the v27 1-to-1 migration target) and warns. A `snap` next to a `snapcraft` that is set is removed without merging: v26 built from
 * `snapcraft` and ignored `snap` then.
 */
function migrateSnap(c: Record<string, any>, changes: MigrationChange[], warnings: string[]) {
  const snap = c.snap
  delete c.snap

  // v26 built from snapcraft and ignored snap whenever snapcraft was set (LinuxTargetHelper.getSnapCore, SnapTarget); a null snapcraft did not count
  if (c.snapcraft != null) {
    changes.push({ key: "snap", description: "removed snap (snapcraft is set: v26 used snapcraft and ignored snap)" })
    if (isPlainObject(snap) && Object.keys(snap).length > 0) {
      warnings.push(
        `snap was removed without merging [${Object.keys(snap).join(", ")}] into snapcraft: v26 used snapcraft and ignored snap when both were set. ` +
          "See https://www.electron.build/docs/migration/v27-config-changes#snap-snapcraft"
      )
    }
    return
  }

  if (snap == null || typeof snap !== "object") {
    changes.push({ key: "snap", description: "removed empty snap config (use snapcraft in v27)" })
    return
  }

  const snapcraft: Record<string, any> = { ...(c.snapcraft ?? {}) }
  const rest: Record<string, any> = { ...snap }
  let base: string | undefined = rest.base
  delete rest.base

  if (base === "custom") {
    // electron-builder 26 could not build a snap with base: custom; it moves to snapcraft unchanged, and the user replaces it with a
    // pass-through snapcraft.custom.yaml (the path of a snapcraft.yaml, or the yaml as an object)
    snapcraft.base = "custom"
    Object.assign(snapcraft, rest)
    c.snapcraft = snapcraft
    changes.push({ key: "snap", description: "moved snap (base: custom) → snapcraft verbatim" })
    return
  }

  let assumed = false
  if (base == null || !SNAP_BASES.has(base)) {
    if (base != null) {
      warnings.push(`snap config had an unrecognized base "${base}"; assumed "core20". Verify the snapcraft.base value (core18/core20/core22/core24/custom).`)
    }
    base = "core20"
    assumed = true
  }

  if (base === "core24") {
    const unsupported = SNAP_CORE24_UNSUPPORTED.filter(k => k in rest)
    for (const k of unsupported) {
      delete rest[k]
    }
    if (unsupported.length > 0) {
      warnings.push(
        `snap config set [${unsupported.join(", ")}], which the v27 snapcraft.core24 options do not support (core24 builds with the snapcraft CLI directly); they were dropped.`
      )
    }
  }

  // the snap target reads artifactName and publish on snapcraft itself, not under the base key (v26 read them on snap)
  const snapcraftLevel = (["artifactName", "publish"] as const).filter(key => key in rest)
  for (const key of snapcraftLevel) {
    snapcraft[key] = rest[key]
    delete rest[key]
  }

  snapcraft.base = base
  snapcraft[base] = { ...(snapcraft[base] ?? {}), ...rest }
  c.snapcraft = snapcraft
  changes.push({
    key: "snap",
    description:
      `moved snap → snapcraft.${base}${assumed ? " (base defaulted to core20)" : ""}` +
      (snapcraftLevel.length > 0 ? `; ${snapcraftLevel.map(key => `${key} → snapcraft.${key}`).join(", ")}` : ""),
  })
  if (assumed && warnings.every(w => !w.includes("unrecognized base"))) {
    warnings.push('snap config had no "base"; assumed "core20" for snapcraft. Verify and adjust the base if needed (core18/core20/core22/core24).')
  }
}

// ─── File I/O ─────────────────────────────────────────────────────────────────

type ConfigFormat = "json" | "json5" | "yaml" | "toml" | "js"

function formatFromPath(p: string): ConfigFormat {
  const ext = path.extname(p).toLowerCase()
  if (ext === ".json") {
    return "json"
  }
  if (ext === ".json5") {
    return "json5"
  }
  if (ext === ".yml" || ext === ".yaml") {
    return "yaml"
  }
  if (ext === ".toml") {
    return "toml"
  }
  return "js"
}

function serializeConfig(content: Record<string, any>, format: ConfigFormat, originalText: string): string {
  if (format === "yaml") {
    const yaml = _require("js-yaml") as { dump(obj: unknown, opts?: { lineWidth?: number; quotingType?: string; forceQuotes?: boolean }): string }
    return yaml.dump(content, { lineWidth: 120, quotingType: '"', forceQuotes: false })
  }
  // JSON and JSON5: detect original indent level
  const indentMatch = originalText.match(/^{\s*\n( +)/m)
  const indent = indentMatch ? indentMatch[1].length : 2
  return JSON.stringify(content, null, indent) + "\n"
}

interface FoundConfig {
  /** Absolute path to the file, or null when config is in package.json */
  readonly configFile: string | null
  readonly isPackageJson: boolean
  readonly format: ConfigFormat
  readonly rawText: string
  readonly parsed: Record<string, any>
  /** package.json only: a root-level `directories` key was folded into `build.directories` */
  readonly rootDirectoriesMoved?: boolean
}

/** Extensions of the `electron-builder.<ext>` files auto-detected when `--config` is omitted, in lookup order. */
const CONFIG_FILE_EXTENSIONS = ["yml", "yaml", "json", "json5", "toml", "js", "cjs", "mjs", "ts"]

async function findAndLoadConfig(projectDir: string, explicitConfigPath?: string | null): Promise<FoundConfig | null> {
  if (explicitConfigPath != null) {
    const abs = path.resolve(projectDir, explicitConfigPath)
    const text = await readFileSafe(abs)
    if (text == null) {
      log.error({ configFile: abs }, "config file not found")
      return null
    }
    const format = formatFromPath(abs)
    return { configFile: abs, isPackageJson: false, format, rawText: text, parsed: parseConfig(text, format) }
  }

  // Check package.json build key first
  const pkgPath = path.join(projectDir, "package.json")
  const pkgText = await readFileSafe(pkgPath)
  if (pkgText != null) {
    const pkg = JSON.parse(pkgText)
    if (pkg.build != null && typeof pkg.build === "object") {
      const build: Record<string, any> = pkg.build
      let rootDirectoriesMoved = false
      if (pkg.directories != null && build.directories == null) {
        build.directories = pkg.directories
        rootDirectoriesMoved = true
      }
      return { configFile: null, isPackageJson: true, format: "json", rawText: pkgText, parsed: build, rootDirectoriesMoved }
    }
  }

  // Standalone config files
  const candidates = CONFIG_FILE_EXTENSIONS.map(ext => path.join(projectDir, `electron-builder.${ext}`))
  for (const candidate of candidates) {
    const text = await readFileSafe(candidate)
    if (text != null) {
      const format = formatFromPath(candidate)
      return { configFile: candidate, isPackageJson: false, format, rawText: text, parsed: parseConfig(text, format) }
    }
  }

  return null
}

function parseConfig(text: string, format: ConfigFormat): Record<string, any> {
  if (format === "js") {
    // Programmatic configs (JS/TS/MJS/CJS) can't be parsed; migrateSchema will bail with manual steps
    return {}
  }
  if (format === "yaml") {
    const yaml = _require("js-yaml") as { load(text: string): unknown }
    return yaml.load(text) as Record<string, any>
  }
  if (format === "toml") {
    const toml = _require("toml") as { parse(text: string): any }
    return toml.parse(text)
  }
  // json5 and json: the build reads electron-builder.json with json5 too (app-builder-lib util/config/load.ts readConfig)
  const json5 = _require("json5") as { parse(text: string): any }
  return json5.parse(text)
}

function isStrictJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

async function readFileSafe(p: string): Promise<string | null> {
  return orNullIfFileNotExist(fs.readFile(p, "utf8"))
}

/**
 * `arg` as one argument of a command printed for the user to run: as it is when it has only letters, digits and `_@%+=:,./-` (and `\`
 * and `~` on Windows), otherwise quoted, in double quotes on Windows (cmd.exe and PowerShell) and in single quotes elsewhere.
 */
export function quoteShellArgument(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return /^[\w@%+=:,./\\~-]+$/.test(arg) ? arg : `"${arg}"`
  }
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`
}

/**
 * Warnings for the config files of the project that `extendsValue` (the `extends` of `child`) names, and the ones those extend in turn,
 * that `migrate-schema` would rewrite or cannot read: it rewrites only the config it loaded, while the build checks the config merged with
 * them. A file with only advisories (a valid v27 config can have them), only keys that migrate-schema leaves in place and reports, or only
 * rewrites of values a v27 config can have as well ({@link MigrationChange.validInV27}) is not named: on a v27 file, a bare `mac.sign: null`
 * means "do not sign", and the build warns when it skips signing for one. An entry is resolved against the project directory, as the build
 * does; one with no file there (a package path, which the build resolves from node_modules) and the `react-cra` preset are skipped. The
 * `extends` of a JS/TS config is read where it is a string literal, or an array literal of them.
 */
export async function parentConfigWarnings(projectDir: string, child: string, extendsValue: unknown, seen: Set<string>): Promise<string[]> {
  const warnings: string[] = []
  for (const entry of asArray(extendsValue)) {
    if (typeof entry !== "string" || entry === "react-cra") {
      continue
    }
    const file = entry.startsWith("file:") ? entry.substring("file:".length) : entry
    const abs = path.resolve(projectDir, file)
    if (seen.has(abs)) {
      continue
    }
    seen.add(abs)
    const command = `electron-builder migrate-schema --config ${quoteShellArgument(file)}${projectDir === process.cwd() ? "" : ` --project-dir ${quoteShellArgument(projectDir)}`}`
    const link = "See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator"
    const cannotRead = `${child} extends ${file}, which migrate-schema cannot read: run \`${command}\` for it as well. ${link}`
    const format = formatFromPath(abs)
    let text: string | null
    let parsed: unknown = null
    try {
      text = await readFileSafe(abs)
      if (text != null && format !== "js") {
        parsed = parseConfig(text, format)
      }
    } catch {
      warnings.push(cannotRead)
      continue
    }
    if (text == null) {
      continue
    }

    let needsMigration: boolean
    let parentExtends: unknown
    if (format === "js") {
      const result = migrateProgrammaticSource(text, abs, projectDir)
      if (result.status === "unsupported") {
        warnings.push(cannotRead)
        continue
      }
      needsMigration = result.status === "migrated" && result.changes.some(change => change.validInV27 !== true)
      parentExtends = result.extendsSpecs
    } else if (isPlainObject(parsed)) {
      needsMigration = migrateConfig(parsed).changes.some(change => change.validInV27 !== true)
      parentExtends = parsed.extends
    } else {
      warnings.push(cannotRead)
      continue
    }
    if (needsMigration) {
      warnings.push(`${child} extends ${file}, which uses v26 options: migrate-schema rewrites only ${child}. Run \`${command}\` as well. ${link}`)
    }
    warnings.push(...(await parentConfigWarnings(projectDir, file, parentExtends, seen)))
  }
  return warnings
}

async function writeBackConfig(found: FoundConfig, migrated: Record<string, any>, projectDir: string): Promise<string> {
  if (found.isPackageJson) {
    const pkgPath = path.join(projectDir, "package.json")
    const pkg = JSON.parse(found.rawText)
    pkg.build = migrated
    if (found.rootDirectoriesMoved) {
      delete pkg.directories
    }
    const indentMatch = found.rawText.match(/^{\s*\n( +)/m)
    const indent = indentMatch ? indentMatch[1].length : 2
    await fs.writeFile(pkgPath, JSON.stringify(pkg, null, indent) + "\n", "utf8")
    return "package.json"
  }
  const serialized = serializeConfig(migrated, found.format, found.rawText)
  await fs.writeFile(found.configFile!, serialized, "utf8")
  return path.relative(projectDir, found.configFile!)
}

// ─── CLI command ──────────────────────────────────────────────────────────────

export function configureMigrateSchemaCommand(yargs: Argv): Argv {
  return yargs
    .option("config", {
      alias: "c",
      type: "string",
      description: "Path to config file (auto-detected if omitted)",
    })
    .option("project-dir", {
      type: "string",
      description: "Project root directory",
      default: process.cwd(),
    })
    .option("dry-run", {
      alias: "n",
      type: "boolean",
      default: false,
      description: "Print what would change without writing",
    })
}

export async function migrateSchema(args: any): Promise<void> {
  const projectDir: string = path.resolve((args["project-dir"] as string | undefined) ?? process.cwd())
  const configPath: string | null = (args.config as string | undefined) ?? null
  const dryRun: boolean = (args["dry-run"] as boolean | undefined) ?? false

  const found = await findAndLoadConfig(projectDir, configPath)
  if (found == null) {
    // A missing --config file was already reported by findAndLoadConfig.
    if (configPath == null) {
      log.error(
        { projectDir },
        `no config found — checked the "build" key of package.json and electron-builder.{${CONFIG_FILE_EXTENSIONS.join(",")}}. ` +
          "If your config file has another name (e.g. one you pass to `electron-builder --config`), run `electron-builder migrate-schema --config <path>`, " +
          "or, for a build script that passes `config` to `build()`, `electron-builder migrate-schema --config <script>`"
      )
    }
    process.exit(1)
  }

  const location = found.isPackageJson ? 'package.json ("build" key)' : path.relative(projectDir, found.configFile!)
  log.info({ file: location }, "loaded config")
  for (const warning of await parentConfigWarnings(projectDir, location, found.parsed.extends, new Set([found.configFile ?? path.join(projectDir, "package.json")]))) {
    log.warn(null, warning)
  }

  // Programmatic formats (JS/TS) are rewritten surgically via an AST-located text codemod.
  if (found.format === "js") {
    await migrateProgrammaticConfigFile(found, location, projectDir, dryRun)
    return
  }

  // TOML: can parse but not serialize (toml lib is read-only)
  const isToml = found.format === "toml"

  const result = migrateConfig(found.parsed)
  const { migrated, warnings, advisories } = result
  const changes = [...result.changes]
  if (found.rootDirectoriesMoved) {
    changes.push({ key: "directories", description: "moved package.json root-level directories → build.directories" })
  }
  const modified = result.modified || found.rootDirectoriesMoved === true

  for (const change of changes) {
    log.info({ key: change.key }, change.description)
  }
  for (const warning of warnings) {
    log.warn(null, warning)
  }
  // Advisories are informational and surface even when nothing changed; they never cause a rewrite.
  for (const advisory of advisories) {
    log.warn(null, advisory)
  }

  if (!modified) {
    // A kept key (e.g. a customNsisBinary with a url) leaves the config unmodified but is not "up to date".
    if (advisories.length === 0 && warnings.length === 0) {
      log.info({ file: location }, "config is already up to date — no changes needed")
    }
    return
  }

  if (isToml) {
    log.warn({ file: location }, "TOML configs cannot be automatically rewritten; apply the changes above manually")
    return
  }

  if (found.format === "json5" || (found.format === "json" && !found.isPackageJson && !isStrictJson(found.rawText))) {
    log.warn({ file: location }, `${location} ${dryRun ? "would be" : "is"} re-serialized as plain JSON: comments and other JSON5 syntax are not preserved`)
  }

  if (dryRun) {
    log.info(null, "dry run — no files written")
    return
  }

  const written = await writeBackConfig(found, migrated, projectDir)
  log.info({ file: written }, "wrote migrated config")
}

/** Logged when the TypeScript 5 or 6 compiler API the JS/TS codemod needs is not installed; the manual steps follow. */
export const TYPESCRIPT_COMPILER_API_NOT_FOUND =
  "auto-migration of programmatic configs needs the TypeScript 5 or 6 compiler API, which was found neither in the project nor where electron-builder is installed " +
  "(the `typescript` package of TypeScript 7 has none). Install `@typescript/typescript6` in the project (e.g. `npm i -D @typescript/typescript6`, which works " +
  "next to TypeScript 7) or `typescript@6`, or apply these changes manually:"

async function migrateProgrammaticConfigFile(found: FoundConfig, location: string, projectDir: string, dryRun: boolean): Promise<void> {
  if (loadTypeScript(projectDir) == null) {
    log.warn({ file: location }, TYPESCRIPT_COMPILER_API_NOT_FOUND)
    printManualSteps()
    return
  }

  const result = migrateProgrammaticSource(found.rawText, found.configFile!, projectDir)
  for (const warning of await parentConfigWarnings(projectDir, location, result.extendsSpecs, new Set(found.configFile == null ? [] : [found.configFile]))) {
    log.warn(null, warning)
  }

  const printAdvisories = () => {
    for (const advisory of result.advisories) {
      log.warn(null, advisory)
    }
  }

  if (result.status === "unsupported") {
    log.warn({ file: location, reason: result.unsupportedReason }, "this programmatic config could not be auto-migrated; apply these changes manually:")
    printManualSteps()
    printAdvisories()
    return
  }

  if (result.status === "no-op") {
    // A no-op can still carry warnings for keys that cannot be rewritten (e.g. customSquirrelVendorDir).
    for (const warning of result.warnings) {
      log.warn(null, warning)
    }
    if (result.advisories.length === 0 && result.warnings.length === 0) {
      log.info({ file: location }, "config is already up to date — no changes needed")
    }
    printAdvisories()
    return
  }

  for (const change of result.changes) {
    log.info({ key: change.key }, change.description)
  }
  for (const warning of result.warnings) {
    log.warn(null, warning)
  }
  printAdvisories()

  if (dryRun) {
    log.info(null, "dry run — no files written")
    return
  }

  await fs.writeFile(found.configFile!, result.code, "utf8")
  log.info({ file: location }, "wrote migrated config")
}

/** The changes to make by hand, printed when a programmatic config cannot be migrated automatically. */
export const MANUAL_STEPS: ReadonlyArray<string> = [
  "",
  "• Remove electronCompile",
  "• Remove framework, nodeVersion, launchUiVersion",
  "• Remove disableDefaultIgnoredFiles (root and mac/mas/masDev/win/linux); include a default-excluded file with an explicit fileOptions.files glob instead",
  "• Replace npmSkipBuildFromSource with buildDependenciesFromSource, inverting the value (npmSkipBuildFromSource: true → buildDependenciesFromSource: false)",
  '• Move buildDependenciesFromSource, nodeGypRebuild, npmRebuild, nativeRebuilder into nativeModules (rename nativeRebuilder → rebuildMode; drop a "legacy" value)',
  "• Rename asar-unpack / asar-unpack-dir / asar.unpackDir → asarUnpack; then move asarUnpack → asar.unpack",
  "• Move mac/mas/masDev/win/linux asarUnpack → <platform>.asar.unpack (a platform-level asar replaces the root one, so copy the root asar options into it)",
  "• Move disableSanityCheckAsar → asar.disableSanityCheck",
  "• Move disableAsarIntegrity → asar.disableIntegrity",
  "• Copy the root asarUnpack / disableSanityCheckAsar / disableAsarIntegrity (as unpack / disableSanityCheck / disableIntegrity) into the asar of each mac/mas/masDev/win/linux that sets its own asar (true or an object), whether or not it has an asarUnpack: a platform-level asar replaces the root one",
  "• asar: true stays valid; replace it with an asar object only to hold the moved asar options",
  "• Remove appImage.systemIntegration",
  "• Remove linux.syncDesktopName (the installed .desktop filename is always synced from desktopName in v27)",
  "• Rename snap → snapcraft; nest options under a base-named sub-key (default base: core20), keeping artifactName and publish on snapcraft; if snapcraft is already set, delete snap (v26 ignored it)",
  '• On GitHub publish entries, replace vPrefixedTagName: false with tagNamePrefix: "" and vPrefixedTagName: true with tagNamePrefix: "v" (the default), and where the entry sets a non-empty tagNamePrefix, keep it and remove vPrefixedTagName; an empty tagNamePrefix tags releases without a prefix',
  "• Move win.signtoolOptions → win.sign: { type: 'signtool', ...fields }",
  "• Move win.azureSignOptions → win.sign: { type: 'azure', ...fields }; move untyped extra keys into win.sign.additionalMetadata",
  "• Remove win.signExecutable and win.signAndEditExecutable; where either was false, set win.sign: false (resource editing always runs in v27)",
  "• Move helper-bundle-id → mac.helperBundleId",
  "• Replace squirrelWindows.noMsi with squirrelWindows.msi (inverted)",
  "• Replace squirrelWindows.customSquirrelVendorDir with a toolsets.squirrel custom bundle (it must contain an electron-winstaller/vendor/ subtree)",
  "• Move nsis/nsisWeb customNsisBinary.debugLogging → installerDebugLogging (it needs a log-enabled NSIS: the default toolsets.nsis or a log-enabled custom bundle); remove customNsisBinary and customNsisResources; for a custom NSIS, set toolsets.nsis to a custom bundle built from the default NSIS bundle (makensis, the NSIS plugins under plugins/ or windows/Plugins/, and elevate.exe at the bundle root), with the checksum of that bundle archive (SHA-256 hex or base64 SHA-512): https://www.electron.build/docs/migration/v26-to-v27#step-4-custom-nsis-migration-guide",
  "• Move mac/mas/masDev signing fields (identity, entitlements, entitlementsInherit, entitlementsLoginHelper, hardenedRuntime, type, requirements, timestamp, binaries, strictVerify, preAutoEntitlements, provisioningProfile, additionalArguments) into the `sign` object; rename signIgnore → sign.ignore; remove gatekeeperAssess",
  "• In a mas/masDev section without a sign of its own that inherits a custom signer (a string or function mac.sign, or mas.sign for masDev), a sign object replaces that signer for MAS builds: drop the signing fields of the section to keep the custom signer, or move them into its sign to sign with the standard signer",
  "• Remove mac/mas/masDev sign: null (in v27 it skips signing), except in a mas/masDev section that inherits a custom signer: there, replace it with sign: {}, which signs with the standard signer; remove the null values of type, provisioningProfile, binaries, signIgnore, singleArchFiles and x64ArchFiles",
  "• Move mac/mas/masDev mergeASARs / singleArchFiles / x64ArchFiles into the `universal` object",
  "• Rename electronDownload → electronGet (mirror → mirrorOptions.mirror; isVerifyChecksum:false → unsafelyDisableChecksums:true; drop cache/customDir/customFilename/strictSSL/platform/arch/version/force)",
  '• Remove toolsets.* entries set to null (unset resolves to "latest"); replace toolsets.appimage "1.0.2" with "1.0.3" and "1.2.0" with "1.2.1"; remove toolsets.linuxToolsMac (replaced by toolsets.archive)',
  "• Move root-level package.json directories → build.directories",
  "• Move files / extraResources / extraFiles → fileOptions.files / fileOptions.extraResources / fileOptions.extraFiles, at the root and in mac/mas/masDev/win/linux",
  '• Replace includePdb: true with fileOptions.excludedExts: ["default", "!pdb"] (and add "!pdb" to a mac/mas/masDev/win/linux fileOptions.excludedExts that lists "default"); replace includePdb: false with fileOptions.excludedExts: ["default"]',
  "",
  "• Run migrate-schema with --config for each config file your config extends",
  "• For programmatic configs (JS/TS/MJS/CJS), apply the above changes manually to your config object",
  "• For additional guidance, check the migration walkthrough: https://www.electron.build/docs/migration/v26-to-v27",
  "• Full list of breaking changes: https://www.electron.build/docs/migration/v27-breaking-changes",
]

function printManualSteps() {
  for (const step of MANUAL_STEPS) {
    process.stdout.write(`  ${step}\n`)
  }
}
