/**
 * Single source of truth for the v26 → v27 configuration migration.
 *
 * Two consumers read this table and must never drift apart:
 *  - `checkLegacyConfiguration` (this package) — the build-time guard that tells a user who upgraded
 *    without reading the migration guide exactly which key moved where.
 *  - `electron-builder migrate-schema` (the `electron-builder` package) — the opt-in rewriter.
 *
 * The migrator lives in a package that depends on this one, so the table has to live here for both
 * to share it. Keeping the field lists in one place is not cosmetic: `gatekeeperAssess` was moved
 * into `mac.sign` by the migrator while the schema rejected it there, producing configs that failed
 * validation on the next build.
 */

/** macOS signing fields that moved from the platform root into the `sign` (ElectronSignOptions) bag. */
export const MAC_SIGN_FIELDS = [
  "identity",
  "entitlements",
  "entitlementsInherit",
  "entitlementsLoginHelper",
  "provisioningProfile",
  "type",
  "binaries",
  "requirements",
  "hardenedRuntime",
  "strictVerify",
  "preAutoEntitlements",
  "timestamp",
  "additionalArguments",
] as const

/**
 * macOS signing fields that were removed outright rather than moved under `sign`.
 * `@electron/osx-sign` 2.x dropped the `spctl --assess` step, so there is no `sign.gatekeeperAssess`
 * to migrate to — `ElectronSignOptions` omits it and the schema rejects it.
 */
export const MAC_SIGN_REMOVED_FIELDS = ["gatekeeperAssess"] as const

/** Universal-build fields that moved from the platform root into the `universal` bag. */
export const MAC_UNIVERSAL_FIELDS = ["mergeASARs", "singleArchFiles", "x64ArchFiles"] as const

/**
 * Azure Trusted Signing typed fields in v27 (everything else is an extra key → `additionalMetadata`).
 * `type` is included so it is not mistakenly moved to `additionalMetadata` if already present.
 */
export const AZURE_KNOWN_FIELDS = new Set([
  "type",
  "endpoint",
  "codeSigningAccountName",
  "certificateProfileName",
  "publisherName",
  "fileDigest",
  "timestampRfc3161",
  "timestampDigest",
  "additionalMetadata",
])

/** `electronDownload` fields with no equivalent in the v27 `ElectronGetOptions` (@electron/get v5) shape. */
export const ELECTRON_DOWNLOAD_DROPPED = ["cache", "customDir", "customFilename", "strictSSL", "platform", "arch", "version", "force"] as const

/** Platform keys that accept the macOS signing/universal options. */
export const MAC_PLATFORM_KEYS = ["mac", "mas", "masDev"] as const

/** Config sections typed as `CommonNsisOptions`, which accepted `customNsisBinary` / `customNsisResources` in v26. */
export const NSIS_CONFIG_KEYS = ["nsis", "nsisWeb", "portable"] as const

/** Every platform key that accepted the shared per-platform options in v26. */
export const ALL_PLATFORM_KEYS = ["mac", "mas", "masDev", "win", "linux"] as const

/** Overview of the v27 breaking changes. Each change is documented on one of the category pages below. */
export const BREAKING_CHANGES_URL = "https://www.electron.build/docs/migration/v27-breaking-changes"
export const CONFIG_CHANGES_URL = "https://www.electron.build/docs/migration/v27-config-changes"
export const BUILD_CHANGES_URL = "https://www.electron.build/docs/migration/v27-build-changes"
export const RUNTIME_CHANGES_URL = "https://www.electron.build/docs/migration/v27-runtime-changes"
export const DEVELOPER_CHANGES_URL = "https://www.electron.build/docs/migration/v27-developer-changes"

/**
 * File-copy options nested under `fileOptions`, at the configuration root and on every platform key
 * (`files` → `fileOptions.files`, `mac.extraResources` → `mac.fileOptions.extraResources`, …).
 *
 * Unlike the options in {@link LEGACY_CONFIG_OPTIONS}, flat keys are not rejected: they are normalized into
 * `fileOptions` with a warning when the configuration is loaded, before validation, although the types and the
 * schema only have `fileOptions`.
 */
export const FILE_OPTION_KEYS = ["files", "extraResources", "extraFiles"] as const

/** Anchor of the `fileOptions` entry within the config-changes page. */
export const FILE_OPTIONS_ANCHOR = "file-options-fileoptions"

export interface LegacyConfigOption {
  /** The removed key itself. */
  readonly key: string
  /** Path to the object holding `key`. Empty = the configuration root. */
  readonly parent?: readonly string[]
  /**
   * When set, `parent` is ignored and one entry is generated per platform key:
   * `"mac"` → mac/mas/masDev, `"all"` → those plus win/linux.
   */
  readonly scope?: "mac" | "all"
  /** The v27 form, or `null` when the option was removed with no replacement. */
  readonly replacement: string | null
  /** True when `electron-builder migrate-schema` rewrites this automatically. */
  readonly autoMigrated: boolean
  readonly severity: "error" | "warn"
  /** Extra sentence appended to the message — inverted polarity, lost behaviour, etc. */
  readonly detail?: string
  /** Anchor within the config-changes page, or within `docsUrl` when set. */
  readonly anchor: string
  /** Page holding `anchor` when it is not the config-changes page. */
  readonly docsUrl?: string
  /** Set for an option that electron-builder 26 rejected as well: its message names no release. */
  readonly rejectedBy26?: true
}

const MAC_SIGN_ANCHOR = "macos-signing-macsign"
const ASAR_ANCHOR = "asar-options-asar"
const NATIVE_MODULES_ANCHOR = "native-module-options-nativemodules"
const ELECTRON_GET_ANCHOR = "electrondownload-electronget"
const WIN_SIGN_ANCHOR = "windows-signing-winsign"
const CUSTOM_NSIS_ANCHOR = "customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis"
const DISABLE_DEFAULT_IGNORED_FILES_DETAIL =
  'To keep a default-excluded file, name it concretely in a `fileOptions.files` glob instead — e.g. `"fileOptions": { "files": ["**/*", "**/*.obj"] }`.'
const TOOLSETS_NSIS_DETAIL =
  "Set a custom NSIS bundle via `toolsets.nsis: { url, checksum, version }`. " +
  "This is not a rename. The artifacts provided by `.customNsisBinary` & `.customNsisResources` have been merged into one toolset. " +
  "To continue using custom NSIS binary/resources in your build see (https://www.electron.build/docs/toolsets#custom-nsis-bundle-layout). " +
  "For a complete migration guide from `.customNsisBinary` & `.customNsisResources` to " +
  "the new `toolsets.nsis` bundle see (https://www.electron.build/docs/migration/v26-to-v27#step-4-custom-nsis-migration-guide)."

export const LEGACY_CONFIG_OPTIONS: readonly LegacyConfigOption[] = [
  // ── Removed outright ──────────────────────────────────────────────────────
  {
    key: "electronCompile",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "electron-compile is unmaintained (no release since 2019). Compile your sources with electron-vite, esbuild, or webpack before packaging.",
    anchor: "electroncompile",
  },
  {
    key: "framework",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: 'Electron is the only supported framework — "electron" was and remains the default. `proton` / `proton-native` and `libui` support was removed.',
    anchor: "framework-nodeversion-launchuiversion",
  },
  {
    key: "nodeVersion",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "It only applied to libui-based frameworks and never affected Electron builds.",
    anchor: "framework-nodeversion-launchuiversion",
  },
  {
    key: "launchUiVersion",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "It only applied to libui-based frameworks on Windows.",
    anchor: "framework-nodeversion-launchuiversion",
  },
  {
    key: "disableDefaultIgnoredFiles",
    scope: "all",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: DISABLE_DEFAULT_IGNORED_FILES_DETAIL,
    anchor: "disabledefaultignoredfiles",
  },
  {
    key: "disableDefaultIgnoredFiles",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: DISABLE_DEFAULT_IGNORED_FILES_DETAIL,
    anchor: "disabledefaultignoredfiles",
  },
  {
    key: "systemIntegration",
    parent: ["appImage"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "Desktop integration is handled automatically by AppImageLauncher.",
    anchor: "appimagesystemintegration",
    rejectedBy26: true,
  },
  {
    key: "syncDesktopName",
    parent: ["linux"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail:
      "The behaviour it gated is now always on: the installed .desktop filename is always derived from `desktopName` (falling back to executableName). " +
      "If you relied on the old filename, set `desktopName` explicitly to control it.",
    anchor: "linuxsyncdesktopname-always-synced",
  },

  // ── Renamed / restructured: native modules ────────────────────────────────
  {
    key: "npmSkipBuildFromSource",
    replacement: "nativeModules.buildDependenciesFromSource",
    autoMigrated: true,
    severity: "error",
    detail: "Note the value is INVERTED — `npmSkipBuildFromSource: true` becomes `nativeModules.buildDependenciesFromSource: false`.",
    anchor: "npmskipbuildfromsource",
    rejectedBy26: true,
  },
  { key: "buildDependenciesFromSource", replacement: "nativeModules.buildDependenciesFromSource", autoMigrated: true, severity: "error", anchor: NATIVE_MODULES_ANCHOR },
  { key: "nodeGypRebuild", replacement: "nativeModules.nodeGypRebuild", autoMigrated: true, severity: "error", anchor: NATIVE_MODULES_ANCHOR },
  { key: "npmRebuild", replacement: "nativeModules.npmRebuild", autoMigrated: true, severity: "error", anchor: NATIVE_MODULES_ANCHOR },
  { key: "nativeRebuilder", replacement: "nativeModules.rebuildMode", autoMigrated: true, severity: "error", anchor: NATIVE_MODULES_ANCHOR },

  // ── Renamed / restructured: asar ──────────────────────────────────────────
  { key: "asarUnpack", scope: "all", replacement: "asar.unpack", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR },
  { key: "asarUnpack", replacement: "asar.unpack", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR },
  { key: "asar-unpack", replacement: "asar.unpack", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR, rejectedBy26: true },
  { key: "asar-unpack-dir", replacement: "asar.unpack", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR, rejectedBy26: true },
  { key: "unpackDir", parent: ["asar"], replacement: "asar.unpack", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR, rejectedBy26: true },
  { key: "disableSanityCheckAsar", replacement: "asar.disableSanityCheck", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR },
  { key: "disableAsarIntegrity", replacement: "asar.disableIntegrity", autoMigrated: true, severity: "error", anchor: ASAR_ANCHOR },

  // ── Renamed / restructured: misc root ─────────────────────────────────────
  { key: "helper-bundle-id", replacement: "mac.helperBundleId", autoMigrated: true, severity: "error", anchor: "buildhelper-bundle-id", rejectedBy26: true },
  {
    key: "includePdb",
    replacement: "fileOptions.excludedExts",
    autoMigrated: true,
    severity: "error",
    detail:
      "`.pdb` symbol files are now one of the extensions excluded by default, so the boolean is replaced by the list of excluded extensions. " +
      '`includePdb: true` becomes `"fileOptions": { "excludedExts": ["default", "!pdb"] }` (the default extensions except `pdb`; on the command line, ' +
      "repeat the flag: `-c.fileOptions.excludedExts=default -c.fileOptions.excludedExts=!pdb`, single-quoting the second one in an interactive bash or zsh); " +
      "`includePdb: false` was the default: where it overrides an `includePdb: true` from another layer (an `extends` parent, or the config file for a `-c` / programmatic value), " +
      'set `"fileOptions": { "excludedExts": ["default"] }` in its place (on the command line, `-c.fileOptions.excludedExts=default`), otherwise remove it.',
    anchor: "includepdb-fileoptionsexcludedexts",
  },
  {
    key: "noMsi",
    parent: ["squirrelWindows"],
    replacement: "squirrelWindows.msi",
    autoMigrated: true,
    severity: "error",
    detail: "Note the value is INVERTED — `noMsi: true` becomes `msi: false`.",
    anchor: "squirrelwindowsnomsi",
    rejectedBy26: true,
  },
  {
    key: "customSquirrelVendorDir",
    parent: ["squirrelWindows"],
    replacement: "toolsets.squirrel",
    autoMigrated: false,
    severity: "error",
    detail:
      "The bundle layout differs: a custom `toolsets.squirrel` bundle (a `ToolsetCustom` object) must contain an `electron-winstaller/vendor/` subtree, " +
      "whereas `customSquirrelVendorDir` pointed at the vendor files directly. Remove the key to use the default Squirrel bundle.",
    anchor: "squirrelwindowscustomsquirrelvendordir",
  },
  {
    key: "snap",
    replacement: "snapcraft",
    autoMigrated: true,
    severity: "error",
    detail: 'The new shape needs an explicit `base` with per-base options nested under it, e.g. `{ "snapcraft": { "base": "core22", "core22": { … } } }`.',
    anchor: "snap-snapcraft",
  },

  // ── Renamed / restructured: electronDownload → electronGet ────────────────
  {
    key: "electronDownload",
    replacement: "electronGet",
    autoMigrated: true,
    severity: "error",
    detail: "The shape also changed to match @electron/get v5: `mirror` → `mirrorOptions.mirror`, `isVerifyChecksum: false` → `unsafelyDisableChecksums: true`.",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "isVerifyChecksum",
    parent: ["electronGet"],
    replacement: "electronGet.unsafelyDisableChecksums",
    autoMigrated: true,
    severity: "error",
    detail: "Note the value is INVERTED — `isVerifyChecksum: false` becomes `unsafelyDisableChecksums: true`.",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "mirror",
    parent: ["electronGet"],
    replacement: "electronGet.mirrorOptions.mirror",
    autoMigrated: true,
    severity: "error",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "cache",
    parent: ["electronGet"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "Electron downloads are cached in @electron/get's cache directory, which has no config key (`ELECTRON_BUILDER_CACHE` does not move it).",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "customDir",
    parent: ["electronGet"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail:
      "For a mirror whose paths differ from the default `v<version>/` layout, set the `ELECTRON_CUSTOM_DIR` environment variable, which @electron/get reads, " +
      "or stage Electron with `electronDist`.",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "customFilename",
    parent: ["electronGet"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail:
      "For a mirror whose file names differ from the default ones, set the `ELECTRON_CUSTOM_FILENAME` environment variable, which @electron/get reads, " +
      "or stage Electron with `electronDist`.",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "strictSSL",
    parent: ["electronGet"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "@electron/get v5 downloads via `fetch`, which has no equivalent option.",
    anchor: ELECTRON_GET_ANCHOR,
  },
  {
    key: "force",
    parent: ["electronGet"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "Set the `ELECTRON_DOWNLOAD_CACHE_MODE` environment variable to `2` to download Electron again: @electron/get then skips reading its cache.",
    anchor: "electrongetoptionsforce-removed",
  },

  // ── Windows signing ───────────────────────────────────────────────────────
  {
    key: "signtoolOptions",
    parent: ["win"],
    replacement: 'win.sign with `type: "signtool"`',
    autoMigrated: true,
    severity: "error",
    detail: "All fields move verbatim; add the `type` discriminator.",
    anchor: WIN_SIGN_ANCHOR,
  },
  {
    key: "azureSignOptions",
    parent: ["win"],
    replacement: 'win.sign with `type: "azure"`',
    autoMigrated: true,
    severity: "error",
    detail:
      "Fields move verbatim; extra keys that used the old index signature move into `additionalMetadata` as strings (leave out one set to `null`, `false` or `0`: v26 left it out of the signing command).",
    anchor: WIN_SIGN_ANCHOR,
  },
  {
    key: "signExecutable",
    parent: ["win"],
    replacement: "win.sign: false",
    autoMigrated: true,
    severity: "error",
    detail: "Only the `false` case has an equivalent (it disables signing; resource editing still runs). `signExecutable: true` was the default — delete it.",
    anchor: "winsignexecutable-winsignandeditexecutable-removed",
  },
  {
    key: "signAndEditExecutable",
    parent: ["win"],
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "Resource editing always runs in v27. To skip signing only, set `win.sign: false`; there is no equivalent that also skips resource editing.",
    anchor: "winsignexecutable-winsignandeditexecutable-removed",
  },

  // ── NSIS: custom bundles moved to toolsets.nsis ───────────────────────────
  ...NSIS_CONFIG_KEYS.flatMap((section): LegacyConfigOption[] => [
    {
      key: "customNsisBinary",
      parent: [section],
      replacement: section === "portable" ? "toolsets.nsis" : `\`toolsets.nsis\` and \`${section}.installerDebugLogging\``,
      autoMigrated: false,
      severity: "error",
      detail:
        `Custom NSIS binaries now come from the \`toolsets.nsis\` bundle. ${TOOLSETS_NSIS_DETAIL} ` +
        (section === "portable"
          ? "Property `debugLogging` never had an effect on portable targets and has no equivalent. "
          : `Property \`debugLogging\` is now \`${section}.installerDebugLogging\` (which needs a log-enabled NSIS bundle). `) +
        `\`electron-builder migrate-schema\` moves \`debugLogging\` but cannot convert \`url\` / \`checksum\` / \`version\`.`,
      anchor: CUSTOM_NSIS_ANCHOR,
    },
    {
      key: "customNsisResources",
      parent: [section],
      replacement: "toolsets.nsis",
      autoMigrated: false,
      severity: "error",
      detail: `Custom NSIS resources now come from the \`toolsets.nsis\` bundle. ${TOOLSETS_NSIS_DETAIL}`,
      anchor: CUSTOM_NSIS_ANCHOR,
    },
  ]),

  // ── Toolsets: linuxToolsMac (v27 prereleases) replaced by archive ─────────
  {
    key: "linuxToolsMac",
    parent: ["toolsets"],
    replacement: "toolsets.archive",
    autoMigrated: true,
    severity: "error",
    detail:
      "The linux-tools-mac bundle was removed: `toolsets.archive` replaces it on macOS and Linux, with `xz`, `lzip`, GNU `tar`/`ar`, `bsdtar` and `rpmbuild`. " +
      'Its versions and bundle layout differ, so this is not a rename: remove the key (unset, `toolsets.archive` resolves to "latest"), ' +
      "or set `toolsets.archive` to pin a version, to a custom bundle with the archive bundle's `bin/` layout, or to \"system\" to use the host's tools.",
    anchor: "toolsetslinuxtoolsmac-replaced-by-toolsetsarchive",
  },

  // ── Programmatic PackagerOptions leaking into the config object ───────────
  {
    key: "devMetadata",
    replacement: null,
    autoMigrated: false,
    severity: "error",
    detail: "Put build configuration at the configuration root instead.",
    anchor: "devmetadata-extrametadata-programmatic-packageroptions",
    docsUrl: DEVELOPER_CHANGES_URL,
    rejectedBy26: true,
  },

  // ── macOS signing: one entry per moved field, per platform key ────────────
  ...MAC_SIGN_FIELDS.map((field): LegacyConfigOption => ({
    key: field,
    scope: "mac",
    replacement: `sign.${field}`,
    autoMigrated: true,
    severity: "error",
    anchor: MAC_SIGN_ANCHOR,
  })),
  {
    key: "signIgnore",
    scope: "mac",
    replacement: "sign.ignore",
    autoMigrated: true,
    severity: "error",
    detail: "Renamed to the @electron/osx-sign canonical name.",
    anchor: MAC_SIGN_ANCHOR,
  },
  ...MAC_SIGN_REMOVED_FIELDS.map((field): LegacyConfigOption => ({
    key: field,
    scope: "mac",
    replacement: null,
    autoMigrated: true,
    severity: "error",
    detail: "@electron/osx-sign 2.x removed the `spctl --assess` step entirely, so there is no `sign.gatekeeperAssess` to move it to.",
    anchor: MAC_SIGN_ANCHOR,
  })),
  ...MAC_UNIVERSAL_FIELDS.map((field): LegacyConfigOption => ({
    key: field,
    scope: "mac",
    replacement: `universal.${field}`,
    autoMigrated: true,
    severity: "error",
    anchor: "macuniversal",
  })),
]

/** A `LegacyConfigOption` with its `scope` expanded to a concrete parent path. */
export interface ResolvedLegacyConfigOption extends LegacyConfigOption {
  /** Concrete path of the object holding `key`. */
  readonly parentPath: readonly string[]
  /** Dot-joined `parentPath` + `key`, as it appears in a user's config. */
  readonly fullPath: string
}

function resolve(options: readonly LegacyConfigOption[]): readonly ResolvedLegacyConfigOption[] {
  const resolved: ResolvedLegacyConfigOption[] = []
  for (const option of options) {
    const parents: Array<readonly string[]> =
      option.scope === "mac" ? MAC_PLATFORM_KEYS.map(p => [p]) : option.scope === "all" ? ALL_PLATFORM_KEYS.map(p => [p]) : [option.parent ?? []]
    for (const parentPath of parents) {
      resolved.push({ ...option, parentPath, fullPath: [...parentPath, option.key].join(".") })
    }
  }
  return resolved
}

/** `LEGACY_CONFIG_OPTIONS` with every `scope` expanded into concrete paths. */
export const RESOLVED_LEGACY_CONFIG_OPTIONS: readonly ResolvedLegacyConfigOption[] = resolve(LEGACY_CONFIG_OPTIONS)

/**
 * Renders the user-facing message for a single legacy option.
 *
 * A scoped option's `replacement` is relative to its platform key (`sign.identity`), so it is
 * prefixed with the resolved parent to read as the user wrote it (`mac.sign.identity`).
 */
export function formatLegacyOptionMessage(option: ResolvedLegacyConfigOption): string {
  const lines: string[] = []
  const release = option.rejectedBy26 ? "" : " in electron-builder v27"
  if (option.replacement == null) {
    lines.push(`\`${option.fullPath}\` was removed${release}.`)
  } else {
    // A replacement containing a space is prose ("win.sign with `type: \"signtool\"`") — leave it as-is.
    const replacement = option.replacement.includes(" ")
      ? option.replacement
      : `\`${option.scope == null ? option.replacement : [...option.parentPath, option.replacement].join(".")}\``
    lines.push(`\`${option.fullPath}\` was replaced by ${replacement}${release}.`)
  }
  if (option.detail != null) {
    lines.push(`  ${option.detail}`)
  }
  if (option.autoMigrated) {
    lines.push("  Run `electron-builder migrate-schema` to update your configuration automatically.")
  }
  lines.push(`  ${option.docsUrl ?? CONFIG_CHANGES_URL}#${option.anchor}`)
  return lines.join("\n")
}
