import { TargetConfiguration, TargetSpecificOptions } from "../core.js"
import { PlatformSpecificBuildOptions } from "./PlatformSpecificBuildOptions.js"
import { CustomMacSign } from "../macPackager.js"
import type { OnlySignOptions, SigningDistributionType } from "@electron/osx-sign"
import type { MakeUniversalOpts } from "@electron/universal"

/**
 * Options forwarded to `@electron/universal`'s `makeUniversalApp`.
 * Electron-builder fills in the app paths and `force`; everything else is configurable here
 * and auto-tracks upstream additions to `MakeUniversalOpts`.
 *
 * @see https://github.com/electron/universal
 */
export interface ElectronUniversalOptions extends Omit<MakeUniversalOpts, "x64AppPath" | "arm64AppPath" | "outAppPath" | "force"> {
  /**
   * Whether to merge x64 and arm64 ASARs into one.
   *
   * @default true
   */
  mergeASARs?: boolean
}

/**
 * Signing options passed to `@electron/osx-sign`. Electron-builder owns the fields it must control
 * itself — `app`, `keychain`, `platform`, `version`, and `optionsForFile` — and forwards everything else.
 *
 * Additionally exposes a small set of per-file convenience fields that electron-builder maps
 * internally through `optionsForFile`.
 *
 * @see https://packages.electronjs.org/osx-sign
 */
export interface ElectronSignOptions extends Omit<OnlySignOptions, "optionsForFile" | "version"> {
  /**
   * The type of certificate to use when signing: `development` or `distribution`.
   *
   * Defaults to a value derived from the build flavor: `mas-dev` → `development`, otherwise `distribution`.
   * Set it explicitly to override — e.g. `development` on a darwin build signs with a `Mac Developer` or
   * `Apple Development` certificate instead of `Developer ID Application` and embeds a matching
   * development provisioning profile.
   *
   * Development-signed apps are blocked by Gatekeeper on other machines; users must use the
   * right-click → Open workaround documented at https://support.apple.com/en-us/guide/mac-help/mh40616/mac.
   * Such builds are not suitable for production distribution and cannot be notarized.
   */
  readonly type?: SigningDistributionType
  /**
   * The signing identity (certificate name or SHA-1 hash). Applies to both app signing and DMG signing.
   * Prefer the environment variables `CSC_LINK` / `CSC_NAME` over hardcoding this value.
   *
   * A named identity (this field or `CSC_NAME`) is looked up only in the sources `allowedCredentials` lists, and requires that list.
   *
   * - **Not set** (default): the identity `CSC_NAME` names, else the first valid certificate in the sources `allowedCredentials` lists:
   *   the keychain of `CSC_LINK` or `CSC_KEYCHAIN`, else the keychain search list. Without `allowedCredentials` and any other signing
   *   input, signing is skipped with a warning.
   * - **`null`**: skip signing entirely.
   * - **`"-"`**: ad-hoc signing (requires disabling library validation — see `hardenedRuntime`).
   */
  readonly identity?: string | null
  /**
   * The sources electron-builder may look up the signing identity in, e.g. `["CSC_LINK"]` for the certificate in `CSC_LINK`:
   * - `CSC_LINK`: the temporary keychain electron-builder creates from the certificate of `cscLink` / `CSC_LINK` (and `cscInstallerLink` /
   *   `CSC_INSTALLER_LINK`)
   * - `CSC_KEYCHAIN`: the keychain the `CSC_KEYCHAIN` environment variable names
   * - `keychainSearchList`: the keychain search list of the build machine (`security list-keychains`), searched when no listed keychain is set
   *
   * Required when the build signs with a keychain identity: when `CSC_LINK`, `CSC_KEYCHAIN` or a named identity (`identity`, `CSC_NAME`,
   * `pkg.identity`) is set, for a `mas` / `mas-dev` build, and with `forceCodeSigning`, the build fails without it, and a `CSC_LINK` or
   * `CSC_KEYCHAIN` that is set but not listed fails the build too. Without it and without any of these inputs, the app, the DMG and the
   * `pkg` installer are built unsigned with a warning. Without a named identity, a Developer ID build never signs with an `Apple Development`
   * identity. Applies to the app, the MAS and `pkg` installers and the DMG; `mas.sign` and `masDev.sign` replace the list of `mac.sign`, and
   * a later configuration layer (`extends` child, programmatic or `-c` configuration) replaces the list of an earlier one. A custom signer
   * (a function or a module path in `sign`) lists its sources in {@link MacConfiguration.allowedCredentials}.
   *
   * See [Code Signing for macOS](https://www.electron.build/docs/features/code-signing/code-signing-mac).
   */
  readonly allowedCredentials?: Array<MacSigningCredentialType> | null
  /**
   * Path to the main app entitlements file. Resolved relative to the build resources directory, then the project directory.
   * Falls back to `build/entitlements.mac.plist` (or `build/entitlements.mas.plist` for MAS targets) if it exists.
   * Otherwise `mac` builds use the bundled default, which grants only `com.apple.security.cs.allow-jit`
   * (ad-hoc builds use a bundled ad-hoc template that also disables library validation), and MAS builds use
   * `@electron/osx-sign`'s built-in sandboxed `default.mas.plist`.
   */
  readonly entitlements?: string | null
  /**
   * Path to child entitlements inherited by embedded frameworks and bundles. Resolved relative to the build resources directory, then the project directory.
   * Falls back to `build/entitlements.mac.inherit.plist` (or `build/entitlements.mas.inherit.plist` for MAS targets) if it exists.
   * Otherwise nested binaries receive `@electron/osx-sign`'s per-file defaults (renderer/GPU helpers: `allow-jit`;
   * plugin helper: Chromium's looser set; everything else: `default.darwin.plist`); ad-hoc `mac` builds use the
   * bundled ad-hoc template instead.
   */
  readonly entitlementsInherit?: string | null
  /**
   * Path to entitlements for the Login Helper.
   * Required when using App Sandbox, because the Login Helper cannot inherit entitlements.
   * Defaults to the value of `entitlements`.
   */
  readonly entitlementsLoginHelper?: string | null
  /**
   * Whether to enable [Hardened Runtime](https://developer.apple.com/documentation/security/hardened_runtime).
   *
   * Hardened Runtime is a prerequisite for notarization (mandatory on macOS 10.15+).
   * Defaults to `true` for `darwin` builds and `false` for MAS builds (`mas` and `mas-dev`).
   */
  readonly hardenedRuntime?: boolean
  /**
   * Path to a [requirements file](https://developer.apple.com/library/mac/documentation/Security/Conceptual/CodeSigningGuide/RequirementLang/RequirementLang.html).
   * Not applicable for MAS.
   */
  readonly requirements?: string | null
  /**
   * URL of the timestamp authority server. Passed per-file to `codesign --timestamp=<url>`.
   */
  readonly timestamp?: string | null
  /**
   * Extra arguments passed to each `codesign` invocation.
   * @example ["--deep"]
   */
  readonly additionalArguments?: Array<string> | null
}

/** A source of the macOS code signing identity, as `mac.sign.allowedCredentials` lists it. */
export type MacSigningCredentialType = "CSC_LINK" | "CSC_KEYCHAIN" | "keychainSearchList"

export type MacOsTargetName = "default" | "dmg" | "mas" | "mas-dev" | "pkg" | "7z" | "zip" | "tar.xz" | "tar.lz" | "tar.gz" | "tar.bz2" | "dir"

export interface MacConfiguration extends PlatformSpecificBuildOptions {
  /**
   * The application category type, as shown in the Finder via *View -> Arrange by Application Category* when viewing the Applications directory.
   *
   * For example, `"category": "public.app-category.developer-tools"` will set the application category to *Developer Tools*.
   *
   * Valid values are listed in [Apple's documentation](https://developer.apple.com/library/ios/documentation/General/Reference/InfoPlistKeyReference/Articles/LaunchServicesKeys.html#//apple_ref/doc/uid/TP40009250-SW8).
   */
  readonly category?: string | null

  /**
   * The target package type: list of `default`, `dmg`, `mas`, `mas-dev`, `pkg`, `7z`, `zip`, `tar.xz`, `tar.lz`, `tar.gz`, `tar.bz2`, `dir`.
   * Note: Squirrel.Mac auto update mechanism requires both `dmg` and `zip` to be enabled, even when only `dmg` is used. Disabling `zip` will break auto update in `dmg` packages.
   * @default default (dmg and zip for Squirrel.Mac)
   */
  readonly target?: Array<MacOsTargetName | TargetConfiguration> | MacOsTargetName | TargetConfiguration | null

  /**
   * The path to application icon.
   * Accepts `.icns` (legacy) or `.icon` (Icon Composer asset).
   * If a `.icon` asset is provided, it will be preferred and compiled to an asset catalog.
   * @default build/icon.icns
   */
  readonly icon?: string | null

  /**
   * The `CFBundleVersion`. Do not use it unless [you need to](https://github.com/electron-userland/electron-builder/issues/565#issuecomment-230678643).
   */
  readonly bundleVersion?: string | null

  /**
   * The `CFBundleShortVersionString`. Do not use it unless you need to.
   */
  readonly bundleShortVersion?: string | null

  /**
   * Whether a dark mode is supported. If your app does have a dark mode, you can make your app follow the system-wide dark mode setting.
   * @default false
   */
  readonly darkModeSupport?: boolean

  /**
   * The bundle identifier to use in the application helper's plist.
   * @default ${appBundleIdentifier}.helper
   */
  readonly helperBundleId?: string | null

  /**
   * The bundle identifier to use in the Renderer helper's plist.
   * @default ${appBundleIdentifier}.helper.Renderer
   */
  readonly helperRendererBundleId?: string | null

  /**
   * The bundle identifier to use in the Plugin helper's plist.
   * @default ${appBundleIdentifier}.helper.Plugin
   */
  readonly helperPluginBundleId?: string | null

  /**
   * The bundle identifier to use in the GPU helper's plist.
   * @default ${appBundleIdentifier}.helper.GPU
   */
  readonly helperGPUBundleId?: string | null

  /**
   * The bundle identifier to use in the EH helper's plist.
   * @default ${appBundleIdentifier}.helper.EH
   */
  readonly helperEHBundleId?: string | null

  /**
   * The bundle identifier to use in the NP helper's plist.
   * @default ${appBundleIdentifier}.helper.NP
   */
  readonly helperNPBundleId?: string | null

  /**
   * The extra entries for `Info.plist`.
   */
  readonly extendInfo?: any

  /**
   * The minimum version of macOS required for the app to run. Corresponds to `LSMinimumSystemVersion`.
   */
  readonly minimumSystemVersion?: string | null

  /** @private */
  readonly cscInstallerLink?: string | null
  /** @private */
  readonly cscInstallerKeyPassword?: string | null

  /**
   * Extra files to put in archive. Not applicable for `tar.*`.
   */
  readonly extraDistFiles?: Array<string> | string | null

  /**
   * How the `zip` target, the file electron-updater downloads on macOS, is laid out for differential updates.
   *
   * - `"compressed"` (the default) — every file deflated, every entry dated when it was built.
   * - `"store-asar"` — `Contents/Resources/app.asar` is stored uncompressed and no entry but the app bundle's own carries a
   *   modification time. A deflated `app.asar` usually changes from the first changed byte to its end, so an app-code
   *   change downloads most of it again; stored, only its changed blocks are downloaded, and the block map cuts its bytes
   *   finer (what `nsis.differentialPackage: "store-asar"` does for the NSIS package). A zip entry's time sits in front of
   *   the entry's data, so every directory and file that a build dates anew starts with a changed block; without the
   *   times, what did not change is byte-identical in two releases. Pair it with `asar.contentAlignment` (e.g. `512`).
   *
   * Universal apps: with `mac.universal.mergeASARs` (the default) the merged `app.asar` is stored, but the merge re-packs it, so
   * `asar.contentAlignment` does not apply to it. With `mergeASARs: false` and slices whose asars differ, `app-x64.asar` and
   * `app-arm64.asar` (the app code, aligned as packed) are stored as well as the small `app.asar` that picks one of them.
   *
   * Trade-offs of `"store-asar"`: the zip grows by what deflating `app.asar` saved, and so does every full download (the
   * first update after an install, or one without the previous zip in the updater's cache); the files of the unpacked app
   * are dated 1980-01-01, only the app bundle keeps its date; the first update from a `"compressed"` zip downloads the
   * stored asar whole, and so does the first update after the block map format changes (see `blockmap`); tools that detect
   * changes by size and modification time (rsync without `--checksum`, some backup tools) can miss a changed file of the
   * installed app. The code signature, the notarization ticket and Gatekeeper's assessment do not cover file times or
   * how a zip compresses. Without an `app.asar` (`asar: false`) only the times change.
   *
   * Needs electron-updater 6.3.0 or later in the installed apps (earlier versions download the zip in full, so a larger
   * zip only costs them more): the build fails when `electronUpdaterCompatibility` includes earlier versions. The build also
   * fails on a macOS build host when the path of the zipped app (the project directory, `directories.output` or any other
   * directory above the `.app`, or the product name) is not NFC-normalized (such a zip is not written by 7-Zip).
   * Applies to the `zip` target of `mac` only.
   * @default compressed
   */
  readonly differentialPackage?: "compressed" | "store-asar" | null

  /**
   * Codesigning configuration. The signing certificate is selected via `sign.identity` (or the
   * `CSC_NAME` environment variable) in the identity sources `sign.allowedCredentials` lists.
   *
   * - **Not set** (default): no identity source is listed, so the app is built unsigned with a warning, and `CSC_LINK`, `CSC_KEYCHAIN`,
   *   `CSC_NAME`, a `mas` build or `forceCodeSigning` fail the build. Set `sign` to an object with `allowedCredentials` (see
   *   {@link ElectronSignOptions.allowedCredentials}) to sign with a keychain identity.
   * - **`null`**: skip signing entirely.
   * - **`string`**: path or module ID of a file that exports a {@link CustomMacSign} function.
   * - **{@link CustomMacSign}**: inline custom signing function (JS/TS config only).
   * - **{@link ElectronSignOptions}**: options forwarded directly to `@electron/osx-sign`.
   *
   * @see {@link ElectronSignOptions}
   * @see https://www.electron.build/docs/features/code-signing
   */
  readonly sign?: CustomMacSign | ElectronSignOptions | string | null

  /**
   * The macOS identity sources for a custom signer (a function or a module path in `sign`), which has no object to hold
   * {@link ElectronSignOptions.allowedCredentials}: `CSC_LINK`, `CSC_KEYCHAIN`, `keychainSearchList`, with the same meaning and rules.
   * The identity found there is passed to the custom signer, and the `pkg` installer and the DMG look up theirs there too. Set it
   * or `sign.allowedCredentials`, not both (the build fails); `mas.allowedCredentials` and `masDev.allowedCredentials` replace it.
   *
   * See [Code Signing for macOS](https://www.electron.build/docs/features/code-signing/code-signing-mac#identity-sources).
   */
  readonly allowedCredentials?: Array<MacSigningCredentialType> | null

  /**
   * Options forwarded to `@electron/universal` when building a universal (multi-arch) app.
   * Has no effect unless the target arch is `universal`.
   *
   * @see {@link ElectronUniversalOptions}
   * @see https://github.com/electron/universal
   */
  readonly universal?: ElectronUniversalOptions | null

  /**
   * Whether to notarize the app with [@electron/notarize](https://github.com/electron/notarize).
   *
   * - unset (the default): notarize when notarization credentials are set, otherwise skip it with a warning.
   * - `true`: notarization is required: the build fails when no credentials are set, wherever notarization would run (a macOS host,
   *   outside a pull-request build, with signing not turned off), at build start and when notarizing.
   * - `false`: never notarize (for an ad-hoc or development-signed app, or one notarized in an `afterSign` hook).
   *
   * The credentials are one of the following sets of environment variables:
   *
   * 1. `APPLE_API_KEY` (path to the `.p8` file, or its contents base64-encoded), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.
   * 2. `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`
   * 3. `APPLE_KEYCHAIN` and `APPLE_KEYCHAIN_PROFILE`
   *
   * For security reasons it is recommended to use the first option (see https://github.com/electron-userland/electron-builder/issues/7859)
   */
  readonly notarize?: boolean

  /**
   * Whether to embed the [ASAR integrity](https://www.electronjs.org/docs/latest/tutorial/asar-integrity) digest into the Electron Framework binary.
   *
   * The digest covers the `ElectronAsarIntegrity` entries of `Info.plist`: with the `enableEmbeddedAsarIntegrityValidation` fuse (see `electronFuses`), Electron refuses to start an app whose entries do not match it. Embedding the digest modifies the Electron Framework, which is then signed again ad hoc; code signing the app replaces that signature.
   *
   * Applies only when:
   * - Electron is 41 or later
   * - the build runs on macOS (`codesign` signs the modified framework again)
   * - `asar` is enabled and `asar.disableIntegrity` is not `true`
   *
   * Set to `false` if you change `app.asar` or `Info.plist` after the `afterPack` hook, sign the app yourself in `afterPack`, or merge separately built `x64` and `arm64` apps with `@electron/universal` yourself (build the `universal` arch instead).
   * @default true
   */
  readonly asarIntegrityDigest?: boolean
}

export interface DmgOptions extends TargetSpecificOptions {
  /**
   * The path to background image (default: `build/background.tiff` or `build/background.png` if exists). The resolution of this file determines the resolution of the installer window.
   * If background is not specified, use `window.size`. Default locations expected background size to be 540x380.
   * @see [DMG with Retina background support](http://stackoverflow.com/a/11204769/1910191).
   */
  background?: string | null

  /**
   * The background color (accepts css colors). Used when no background image is set.
   * @default #ffffff
   */
  backgroundColor?: string | null

  /**
   * The path to DMG icon (badge icon), which will be shown when mounted, relative to the [build resources](https://www.electron.build/contents#extraresources) or to the project directory.
   */
  badgeIcon?: string | null

  /**
   * The path to DMG icon (volume icon), which will be shown when mounted, relative to the [build resources](https://www.electron.build/contents#extraresources) or to the project directory.
   * Defaults to the application icon (`build/icon.icns`).
   */
  icon?: string | null

  /**
   * The size of all the icons inside the DMG.
   * @default 80
   */
  readonly iconSize?: number | null

  /**
   * The size of all the icon texts inside the DMG.
   * @default 12
   */
  readonly iconTextSize?: number | null

  /**
   * The title of the produced DMG, which will be shown when mounted (volume name).
   *
   * Macros `${productName}`, `${name}`, `${version}`, `${shortVersion}` (`mac.bundleShortVersion` or else the version) and
   * `${arch}` (a suffix such as `-arm64`, empty for the default architecture) are supported. In the default, the product name is written as in file names.
   * @default ${productName} ${shortVersion}${arch}
   */
  readonly title?: string | null

  /**
   * The content — to customize icon locations. The x and y coordinates refer to the position of the **center** of the icon (at 1x scale), and do not take the label into account.
   */
  contents?: Array<DmgContent>

  /**
   * The disk image format. `ULFO` (lzfse-compressed image (OS X 10.11+ only)). `ULMO` (lzma-compressed image (macOS 10.15+ only)).
   *
   * Defaults to `UDRO` if `compression` is `store`, `UDBZ` if it is `maximum`, and `UDZO` otherwise.
   */
  format?: "UDRW" | "UDRO" | "UDCO" | "UDZO" | "UDBZ" | "ULFO" | "ULMO"

  /**
   * The filesystem for the DMG volume (e.g. `"APFS"` or `"HFS+"`)
   * As of v27 this defaults to APFS. Set it explicitly to `"HFS+"` if you need compatibility with older macOS versions (pre-10.13 High Sierra cannot mount APFS volumes).
   * @default APFS
   */
  readonly filesystem?: "HFS+" | "APFS" | null

  /**
   * The initial size of the DMG filesystem. Accepts the same syntax as the `-size` argument to `hdiutil`, e.g. `"150m"`, `"4g"`.
   * If not specified, the size is calculated automatically.
   * Set this explicitly for large apps or apps with sparse files to avoid "No space left on device" errors.
   */
  readonly size?: string | null

  /**
   * Whether to shrink the DMG filesystem to the minimum size after copying files.
   * Set to `false` to preserve the explicit `size` you specified.
   * @default true
   */
  readonly shrink?: boolean

  /**
   * The DMG window position and size. With y co-ordinates running from bottom to top.
   *
   * The Finder makes sure that the window will be on the user’s display, so if you want your window at the top left of the display you could use `"x": 0, "y": 100000` as the x, y co-ordinates.
   * It is not to be possible to position the window relative to the [top left](https://github.com/electron-userland/electron-builder/issues/3990#issuecomment-512960957) or relative to the center of the user’s screen.
   */
  window?: DmgWindow

  /**
   * Whether to create internet-enabled disk image (when it is downloaded using a browser it will automatically decompress the image, put the application on the desktop, unmount and remove the disk image file).
   *
   * Has no effect: macOS 10.15 removed internet-enabled disk images, and building a DMG needs macOS 11 or later.
   * @default false
   */
  readonly internetEnabled?: boolean

  /**
   * Whether to sign the DMG or not. Signing is not required and will lead to unwanted errors in combination with notarization requirements.
   * @default false
   */
  readonly sign?: boolean

  /**
   * License agreement to display when the DMG is mounted.
   *
   * Accepts a single file path (`.rtf`, `.txt`, or `.html`) used as the English/default license,
   * or a language-code → file-path map for multi-language builds.
   *
   * When set, this takes precedence over the file-naming convention
   * (`license_en.txt`, etc. in the build resources directory).
   * Paths are resolved relative to the build resources directory or project root.
   *
   * @example Single language
   * ```yaml
   * dmg:
   *   license: "build/license.rtf"
   * ```
   *
   * @example Multi-language
   * ```yaml
   * dmg:
   *   license:
   *     en_US: "build/license.rtf"
   *     de_DE: "build/license_de.txt"
   *     ja_JP: "build/license_ja.txt"
   * ```
   *
   * If not set, electron-builder scans the build resources directory for
   * `license_LANG.{rtf,txt,html}` files automatically.
   */
  license?: string | Record<string, string> | null

  /**
   * @private
   * @default true
   */
  writeUpdateInfo?: boolean
}

/**
 * With a background image (the default), each unset value is derived from the image. With `backgroundColor`, the unset values of a set
 * `window` use fixed defaults; without `window`, dmgbuild's own window defaults apply.
 */
export interface DmgWindow {
  /**
   * The X position relative to left of the screen. Defaults to 400 with a background image, or 100 with `backgroundColor`.
   */
  x?: number

  /**
   * The Y position relative to bottom of the screen. Defaults to (1440 - background image height) / 2, rounded, with a background image,
   * or 400 with `backgroundColor`.
   */
  y?: number

  /**
   * The width. Defaults to the background image width (540 for the default background), or 540 with `backgroundColor`.
   */
  width?: number

  /**
   * The height. Defaults to the background image height (380 for the default background), or 300 with `backgroundColor`.
   */
  height?: number
}

export interface DmgContent {
  /**
   * The device-independent pixel offset from the left of the window to the **center** of the icon.
   */
  x: number
  /**
   * The device-independent pixel offset from the top of the window to the **center** of the icon.
   */
  y: number
  type?: "link" | "file" | "dir" | "position"

  /**
   * The name of the file within the DMG. Defaults to basename of `path`.
   */
  name?: string

  /**
   * The path of the file within the DMG.
   */
  path?: string
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MasConfiguration extends MacConfiguration {}
