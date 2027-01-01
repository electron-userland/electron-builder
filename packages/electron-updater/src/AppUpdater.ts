import { createRequire } from "node:module"
import {
  blockMapV2ToV3Keys,
  decodeBlockMapV3,
  filterHeaders,
  isBlockMapV3,
  LogLimiter,
  queryParameterNamesForLog,
  toBlockMap,
  urlWithoutQuery,
} from "builder-util-runtime/internal"
import {
  AllPublishOptions,
  asArray,
  CancellationToken,
  CrossOriginHeaderPolicy,
  CrossOriginHop,
  DEFAULT_MAX_UPDATE_INFO_SIZE,
  isLoopbackHostname,
  isValidMaxUpdateInfoSize,
  newError,
  PublishConfiguration,
  UpdateInfo,
  UUID,
  DownloadOptions,
  CancellationError,
  HttpExecutor,
  ProgressInfo,
  BlockMap,
  retry,
  collectManifestSignatures,
  normalizePublicKeyList,
  parsePublicKey,
  verifyManifestSignatures,
  type LimitedLogger,
} from "builder-util-runtime"
import { createHash, randomBytes } from "crypto"
import { release } from "os"
import { EventEmitter } from "events"
import fsExtra from "fs-extra"
import { OutgoingHttpHeaders } from "http"
import { load } from "js-yaml"
import { Lazy } from "lazy-val"
import * as path from "path"
import { eq as isVersionsEqual, gt as isVersionGreaterThan, lt as isVersionLessThan, parse as parseVersion, prerelease as getVersionPreleaseComponents, SemVer } from "semver"
import { inspect } from "util"
import { AppAdapter } from "./AppAdapter.js"
import { createTempUpdateFile, DownloadedUpdateHelper } from "./DownloadedUpdateHelper.js"
import { ElectronAppAdapter } from "./ElectronAppAdapter.js"
import { ElectronHttpExecutor, getNetSession, LoginCallback } from "./electronHttpExecutor.js"
import { GenericProvider } from "./providers/GenericProvider.js"
import { createClient, isUrlProbablySupportMultiRangeRequests } from "./providerFactory.js"
import { acceptHeaderOf, feedBaseUrlOf, Provider, ProviderPlatform, ProviderRuntimeOptions, UPDATE_FILE_TYPE_HINT } from "./providers/Provider.js"
import type { TypedEmitter } from "tiny-typed-emitter"
type Session = Electron.Session
import type { AuthInfo } from "electron"
import { gunzipSync } from "zlib"
import { blockMapSizeLimit, DifferentialDownloaderOptions, ERR_UPDATER_INVALID_BLOCKMAP, getBlockMapEnd } from "./differentialDownloader/DifferentialDownloader.js"
import { GenericDifferentialDownloader } from "./differentialDownloader/GenericDifferentialDownloader.js"
import { fetchBlockMapV3 } from "./differentialDownloader/blockMapV3Fetcher.js"
import { NoOpLogger, nonThrowingAppLogger, nonThrowingLogger, throwIfCancelled } from "./util.js"
import {
  AutoInstallEvent,
  CrossOriginHeadersCallback,
  DOWNLOAD_PROGRESS,
  InstallPendingUpdateOptions,
  Logger,
  QuitAndInstallOptions,
  ResolvedUpdateFileInfo,
  UPDATE_DOWNLOADED,
  UpdateCheckResult,
  DownloadExecutorResult,
  UpdateDownloadedEvent,
  UpdaterSignal,
  VerifyUpdateFile,
  verificationFailureMessage,
} from "./types.js"
import type { NonThrowableLogger, VerifyUpdateSupport } from "./index.js"

// import.meta is empty when a bundler inlines this module into a CommonJS bundle; Electron resolves "electron" from any base path
const require = createRequire(import.meta.url ?? process.execPath)

// shared rather than per-instance so that `updater.verifyUpdateFile === DEFAULT_VERIFY_UPDATE_FILE` identifies "no custom verifier"
const DEFAULT_VERIFY_UPDATE_FILE: VerifyUpdateFile = _params => Promise.resolve({ response: "success" })

// the v27 migration section for the login warnings, which links the login event docs
const LOGIN_MIGRATION_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin"

const CROSS_ORIGIN_HEADERS_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#cross-origin-headers"

const SIGNED_MANIFESTS_DOCS = "https://www.electron.build/docs/migration/v27-build-changes#signed-update-manifests-are-required"

const UNREADABLE_MANIFEST_KEY_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#unreadable-update-manifest-key"

const STAGING_PERCENTAGE_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#staging-percentage-strings"

/** Whether an `updateManifestPublicKey` value has a type that can hold a key: a string or a list of strings. */
function isPublicKeyText(value: unknown): value is string | Array<string> {
  return typeof value === "string" || (Array.isArray(value) && value.every((it: unknown) => typeof it === "string"))
}

/** `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY` for an `updateManifestPublicKey` (`where`) that holds no key. Names what the value is, never the value: it is meant to be a key. */
function noManifestPublicKeyError(where: string, value: unknown): Error {
  const what = isPublicKeyText(value) ? "empty" : Array.isArray(value) ? "a list with an entry that is not a string" : `of type ${typeof value}`
  return newError(
    `${where} holds no key: it must be a string with a public key (PEM or base64 SPKI), or a list of such strings, but it is ${what}. Refusing to update. See ${UNREADABLE_MANIFEST_KEY_DOCS}`,
    "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY"
  )
}

function mergeRequestHeaders(defaults: OutgoingHttpHeaders, overrides: AppUpdater["requestHeaders"]): OutgoingHttpHeaders {
  const entries: Array<[string, OutgoingHttpHeaders[string]]> = []
  const omitted = new Set<string>()
  for (const [name, value] of Object.entries({ ...defaults, ...overrides })) {
    if (value != null) {
      entries.push([name, Array.isArray(value) ? [...value] : value])
    } else if (overrides != null && Object.hasOwn(overrides, name)) {
      omitted.add(name.toLowerCase())
    }
  }
  // Only the app can omit a header. An undefined provider default must not remove an app value with a different spelling.
  // filterHeaders builds a safe copy and removes reserved property names.
  return filterHeaders(Object.fromEntries(entries), name => !omitted.has(name.toLowerCase()))
}

/** `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED`, for `subject`: what needs `autoUpdater.crossOriginHeaders`. */
function crossOriginHeadersNotConfiguredError(subject: string): Error {
  return newError(
    `${subject} requires autoUpdater.crossOriginHeaders, a function that gets the names of the request headers about to be sent to another origin than the update feed and returns the ones to send: ` +
      `set \`autoUpdater.crossOriginHeaders = () => []\` to send none of them. ${CROSS_ORIGIN_HEADERS_DOCS}`,
    "ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED"
  )
}

// The headers the updater builds for each request itself: sent to another origin whatever the callback returns (see
// HttpExecutor.crossOriginHeaders and configureRequestOptions), so leaving them out drops nothing
const UPDATER_OWN_HEADER_NAMES: ReadonlySet<string> = new Set(["accept", "cache-control", "range", "user-agent"])

/**
 * The updater's {@link CrossOriginHeaderPolicy}: asks the app's callback, read from `getCallback` at each hop, which of the request headers to
 * send, and fails the request with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` without a callback, or with
 * `ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS` when it throws or returns anything but an array of strings. The callback never sees a header
 * value, and the errors hold neither a value nor what the callback returned. `onDropped` gets the lowercase names of the app's and the
 * provider's headers the callback left out (never the updater's own), when there are any.
 */
export function createCrossOriginHeaderPolicy(
  getCallback: () => CrossOriginHeadersCallback | null,
  onDropped: (headerNames: ReadonlyArray<string>, hop: CrossOriginHop) => void = () => undefined
): CrossOriginHeaderPolicy {
  return (headers, hop) => {
    const callback = getCallback()
    // a plain-JavaScript app can set anything
    if (typeof callback !== "function") {
      throw crossOriginHeadersNotConfiguredError(`The request to ${hop.to.origin}, another origin than ${hop.from.origin},`)
    }
    const target = `the request from ${hop.from.origin} to ${hop.to.origin}`
    const headerNames = [...new Set(Object.entries(headers).flatMap(([name, value]) => (value == null ? [] : [name.toLowerCase()])))]
    let kept: unknown
    try {
      // copies: the hop's URLs are the updater's
      kept = callback(headerNames, { from: new URL(hop.from.href), to: new URL(hop.to.href) })
    } catch {
      // never the error's message: it could hold a header value
      throw newError(`autoUpdater.crossOriginHeaders threw for ${target}, which is not sent. ${CROSS_ORIGIN_HEADERS_DOCS}`, "ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS")
    }
    if (!Array.isArray(kept) || !kept.every((it: unknown): it is string => typeof it === "string")) {
      // never the value: a mistaken result could hold a header value
      throw newError(
        `autoUpdater.crossOriginHeaders must return an array of header names: got ${Array.isArray(kept) ? "an array with an entry that is not a string" : kept === null ? "null" : typeof kept} for ${target}, which is not sent. ${CROSS_ORIGIN_HEADERS_DOCS}`,
        "ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS"
      )
    }
    const keptNames = new Set(kept.map(it => it.toLowerCase()))
    const droppedNames = headerNames.filter(it => !keptNames.has(it) && !UPDATER_OWN_HEADER_NAMES.has(it))
    if (droppedNames.length !== 0) {
      onDropped(droppedNames, hop)
    }
    return filterHeaders(headers, name => keptNames.has(name.toLowerCase()))
  }
}

export type AppUpdaterEvents = {
  error: (error: Error, message?: string) => void
  /**
   * `url` is the URL of the update request that got the authentication challenge (after a redirect, the redirect's target). When no
   * listener takes `url`, a server's challenge from another origin than the update feed logs a warning: electron-updater 8 will cancel it.
   */
  login: (info: AuthInfo, callback: LoginCallback, url: string) => void
  "checking-for-update": () => void
  "update-not-available": (info: UpdateInfo) => void
  "update-available": (info: UpdateInfo) => void
  "update-downloaded": (event: UpdateDownloadedEvent) => void
  "download-progress": (info: ProgressInfo) => void
  "update-cancelled": (info: UpdateInfo) => void
  "appimage-filename-updated": (path: string) => void
}

export abstract class AppUpdater extends (EventEmitter as new () => TypedEmitter<AppUpdaterEvents>) {
  /**
   * Whether to automatically download an update when it is found.
   * @default true
   */
  autoDownload = true

  /**
   * When a downloaded update is automatically installed (if `quitAndInstall` was not called before).
   *
   * - `"onQuit"` (default) — install on app quit by spawning the installer while the app exits. Linux package targets
   *   (deb, rpm, pacman) run the whole install in the quit: when it fails, for example because the user dismissed the
   *   authentication dialog, an `error` event is emitted and logged, and the app exits without the update (see
   *   {@link cancelQuitOnInstallFailure} to keep it running instead). A quit while an update install runs (`quitAndInstall()`)
   *   waits for it to finish.
   * - `"onNextLaunch"` — defer the install: any app quit persists an install-on-next-launch marker for the downloaded
   *   update; on the next launch the updater re-validates the cached installer against freshly fetched update info and
   *   installs it (see `installPendingUpdateIfAvailable`). This avoids the class of failures where the on-quit installer
   *   process is killed by the OS before it finishes — most notably Windows terminating the detached NSIS installer during
   *   session end (log off / shutdown / restart), which can leave the app uninstalled but not re-installed
   *   (see https://github.com/electron-userland/electron-builder/issues/7807). The automatic install at startup only runs
   *   for targets that can install without an elevation prompt: NSIS (per-user, `isAdminRightsRequired === false`) and
   *   AppImage. Linux package targets (deb, rpm, pacman) always elevate via pkexec/sudo, and NSIS per-machine installs
   *   trigger a UAC prompt, so for those the pending update is kept and `installPendingUpdateIfAvailable()` must be called
   *   explicitly at a moment the app controls.
   * - `"manual"` — never auto-install; the downloaded update stays cached until an explicit `quitAndInstall()`.
   *
   * `"onNextLaunch"` is planned to become the DEFAULT in electron-updater 8 to resolve this class of bug once and for all.
   * @default "onQuit"
   */
  autoInstallEvent: AutoInstallEvent = "onQuit"

  /**
   * Whether a failed install on quit cancels the quit, so that the app keeps running instead of exiting without the
   * update. Linux package targets (deb, rpm, pacman) only, with `autoInstallEvent` `"onQuit"`: with this option, the
   * install on quit runs from `will-quit` rather than `quit`, so that it can still cancel the quit, and knows whether it
   * succeeded. It fails, for example, when the user dismissed the authentication dialog; an `error` event is emitted
   * first, while the quit can still be cancelled. A quit while an update install runs that then fails stays cancelled too.
   *
   * The updater can only see that the quit was cancelled by a `will-quit` listener registered before its own, which it
   * registers once the first update download (or install) starts: a listener registered later that cancels the quit runs
   * after the install. Apps that set this option should register their own `will-quit` listeners before checking for
   * updates. (Without the option, the install runs from `quit`, which is only emitted once every listener let the quit
   * through.)
   *
   * The app keeps running with its windows already closed, so without a tray it is left windowless: listen for `error`
   * to reopen a window, or to quit from a later tick (`setImmediate(() => app.quit())`; Electron ignores `app.quit()`
   * while the quit is still in progress). The next quit is not cancelled and does not try to install that update
   * again; a different update downloaded later is installed on quit, and `quitAndInstall()` can still install it.
   * @default false
   */
  cancelQuitOnInstallFailure = false

  /**
   * @deprecated Removed in electron-updater 7 — use {@link autoInstallEvent}. This accessor is a compatibility shim
   * and will be deleted in electron-updater 8.
   *
   * A boolean cannot express the three install timings, so `autoInstallOnAppQuit` was replaced rather
   * than extended. Without this shim the property assignment silently no-ops on a plain object: an app
   * that set `autoInstallOnAppQuit = false` to opt *out* of install-on-quit would keep the `"onQuit"`
   * default and install on quit anyway — the exact opposite of what it asked for.
   */
  get autoInstallOnAppQuit(): boolean {
    return this.autoInstallEvent === "onQuit"
  }

  set autoInstallOnAppQuit(value: boolean) {
    const mapped: AutoInstallEvent = value ? "onQuit" : "manual"
    this.limitedLogger("removed-auto-install-on-app-quit").warn(
      `autoInstallOnAppQuit was removed in electron-updater 7 — use autoInstallEvent instead. ` +
        `Mapping autoInstallOnAppQuit = ${value} to autoInstallEvent = "${mapped}". ` +
        `This compatibility shim is removed in electron-updater 8. ` +
        `https://www.electron.build/docs/migration/v27-runtime-changes#autoinstallevent-replaces-autoinstallonappquit`
    )
    this.autoInstallEvent = mapped
  }

  /**
   * Installs an update that a previous launch marked as pending (see `autoInstallEvent: "onNextLaunch"` and
   * `quitAndInstall({ waitUntilNextLaunch: true })`), then quits the app.
   *
   * The cached installer is never trusted blindly: a fresh update-info fetch is performed first and the cached file
   * is validated against it (checksum, and code signature where applicable). The pending update is only installed
   * when its version is an installable change from the running app — newer, or older when `allowDowngrade` is set
   * (a loop guard, mirroring `isUpdateAvailable`); otherwise the pending state is cleared.
   *
   * Unlike the automatic startup install, an explicit call is also allowed for targets whose install requires
   * elevation: NSIS per-machine installations (`isAdminRightsRequired === true`) and Linux package targets
   * (deb, rpm, pacman — installed via pkexec/sudo).
   *
   * On macOS this resolves to `false`: Squirrel.Mac already stages downloaded updates natively and applies them when
   * the app is relaunched after quit, so there is no pending-install state managed by electron-updater.
   *
   * @param options See {@link InstallPendingUpdateOptions}. By default the installer runs silently and relaunches the app.
   * @returns `true` if a pending update was validated and its installation was initiated (the app will quit).
   */
  installPendingUpdateIfAvailable(options?: InstallPendingUpdateOptions): Promise<boolean> {
    this.log.info("installPendingUpdateIfAvailable is not supported by this updater implementation, skipping")
    return Promise.resolve(false)
  }

  /**
   * Whether to run the app after finish install when run the installer is NOT in silent mode.
   * @default true
   */
  autoRunAppAfterInstall = true

  /**
   * *GitHub provider only.* Whether to allow update to pre-release versions. Defaults to `true` if application version contains prerelease components (e.g. `0.12.1-alpha.1`, here `alpha` is a prerelease component), otherwise `false`.
   *
   * It does not change `allowDowngrade`. Other providers ignore it.
   * See https://www.electron.build/docs/tutorials/release-using-channels
   */
  allowPrerelease = false

  /**
   * *GitHub provider only.* Get all release notes (from current version to latest), not just the latest.
   * @default false
   */
  fullChangelog = false

  /**
   * Whether to allow version downgrade (when a user from the beta channel wants to go back to the stable channel).
   *
   * When `true`, an update with a lower version than the running app is installed, from any channel; a signed update manifest does not prevent it.
   * Setting `channel` turns this on.
   * See https://www.electron.build/docs/features/signed-update-manifests#what-a-signed-manifest-does-not-cover
   *
   * @default false
   */
  allowDowngrade = false

  /**
   * Whether update requests may use plain `http`. Every request of the updater (the update feed, the update
   * file downloads, blockmaps and every redirect they follow) must use `https`, except to a loopback host (`localhost`, `127.0.0.0/8`,
   * `::1`): any other request, including an `https` request redirected to `http`, fails with `ERR_UPDATER_INSECURE_FEED`.
   *
   * Meant for development and local test servers: set it to `!app.isPackaged` so that it never ships enabled. A packaged app with it set
   * logs a warning once, the first time it loads update info (an update check, or the validation of an update pending install). Set it to
   * `true` in a packaged app only for a feed that cannot be served over `https`:
   * over `http`, the update information and files are checked only by a
   * [signed update manifest](https://www.electron.build/docs/features/signed-update-manifests) and the code signature of the update.
   * A server's authentication challenge on a request that is not `https` and not to a loopback
   * host is then cancelled without emitting `login`, as its authenticity cannot be determined: serve the feed over `https` for the app's
   * `login` handler to answer it.
   *
   * @default false
   */
  allowInsecureFeed = false

  /**
   * *Linux only.* Whether to bypass the package manager's signature/GPG check when installing an `.rpm` auto-update.
   * It does not verify a `.deb`: apt and dpkg check no signature on a local `.deb` file whatever this is set to.
   *
   * electron-builder does not sign Linux packages, so this defaults to `true` to preserve working auto-updates:
   * `--allow-unsigned-rpm` is passed to zypper and `--nogpgcheck` to dnf/yum, and the apt fallback gets
   * `--allow-unauthenticated`, which only accepts dependencies from unauthenticated repositories.
   *
   * What `false` enforces depends on the package manager used on the target system:
   * - dpkg (the default for `.deb`): no effect — dpkg performs no signature verification (a warning is logged);
   *   enforcing `.deb` signatures requires a debsig-verify/debsigs policy on the target system.
   * - apt (`.deb` fallback): `--allow-unauthenticated` is omitted, so dependencies from unauthenticated repositories
   *   are refused; the local `.deb` itself is still not verified (a warning is logged).
   * - zypper: enforced — unsigned/untrusted packages fail to install.
   * - dnf/yum: enforced via `--setopt=localpkg_gpgcheck=1` (local package files are not GPG-checked by default).
   * - bare rpm (fallback): cannot be enforced via the CLI (a warning is logged); admins must configure
   *   `%_pkgverify_level signature` on the target system.
   *
   * pacman and AppImage targets are not affected by this option: `pacman -U` has no per-invocation bypass flag
   * (local-file policy is `LocalFileSigLevel` in `pacman.conf`), and AppImage updates are verified only via the
   * update-manifest checksum.
   *
   * @default true
   */
  allowUnverifiedLinuxPackages = true

  // undefined until the app sets disableWebInstaller, so NsisUpdater can tell a `false` set by the app from the nsis-web default
  private _disableWebInstaller: boolean | undefined = undefined

  // the value of disableWebInstaller while the app has not set it; NsisUpdater sets it to false for an install made by an nsis-web installer
  protected disableWebInstallerDefault = true

  /**
   * Whether to block NSIS web-installer packages, `true` by default:
   * a web-installer update is rejected with `ERR_UPDATER_WEB_INSTALLER_DISABLED` at download time, before an install on next launch, and at install time unless this is `false`.
   *
   * `NsisUpdater` defaults it to `false` for installs made by an `nsis-web` installer built with electron-builder v27+ (`resources/package-type` marker).
   * Set it to `false` explicitly only if you intentionally publish and rely on NSIS web-installer packages and your installs lack that marker.
   *
   * Set it before the app is `ready` (e.g. right after creating the updater) or synchronously in a `ready` handler: the automatic
   * install at launch of an update marked for the next launch (by a quit with `autoInstallEvent: "onNextLaunch"`, or by
   * `quitAndInstall({ waitUntilNextLaunch: true })`) runs right after the app's own `ready` handlers, unless `autoInstallEvent` is
   * `"manual"`, and rejects a web-installer update (clearing its pending-install marker) while this is `true`.
   *
   * @default true
   */
  get disableWebInstaller(): boolean {
    return this._disableWebInstaller ?? this.disableWebInstallerDefault
  }

  set disableWebInstaller(value: boolean) {
    this._disableWebInstaller = value
  }

  // the app itself set disableWebInstaller to false (not the nsis-web default)
  protected get isWebInstallerEnabledByApp(): boolean {
    return this._disableWebInstaller === false
  }

  /**
   * Disable differential downloads (NSIS, macOS and AppImage) and always download the full update file.
   *
   * @default false
   */
  disableDifferentialDownload = false

  /**
   * Allows developer to force the updater to work in "dev" mode, looking for "dev-app-update.yml" instead of "app-update.yml"
   * Dev: `path.join(this.app.getAppPath(), "dev-app-update.yml")`
   * Prod: `path.join(process.resourcesPath!, "app-update.yml")`
   *
   * @default false
   */
  forceDevUpdateConfig = false

  /**
   * The origin (scheme, host and port) to download the block map file of the installed version from. The path of the URL is ignored.
   *
   * The path is the one of the new update file, with the new version replaced by the installed one: for the update
   * `https://dl.example.com/app/2.0.0/App-2.0.0.exe` and the override `https://cdn.example.com`, version 1.0.0 downloads
   * `https://cdn.example.com/app/1.0.0/App-1.0.0.exe.blockmap`. Default: the origin of the update file.
   * The GitLab provider with `uploadTarget: "project_upload"` ignores it: the file is one of the assets of the installed version's release.
   *
   * @default null
   */
  public previousBlockmapBaseUrlOverride: string | null = null

  /**
   * The current application version.
   */
  readonly currentVersion: SemVer

  private _channel: string | null = null

  protected downloadedUpdateHelper: DownloadedUpdateHelper | null = null

  /**
   * Get the update channel. Doesn't return `channel` from the update configuration, only if was previously set.
   */
  get channel(): string | null {
    return this._channel
  }

  /**
   * Set the update channel. Overrides `channel` in the update configuration.
   *
   * Also sets `allowDowngrade` to `true`; set `allowDowngrade = false` after it to refuse downgrades.
   * See https://www.electron.build/docs/features/signed-update-manifests#what-a-signed-manifest-does-not-cover
   */
  set channel(value: string | null) {
    if (value != null) {
      // noinspection SuspiciousTypeOfGuard
      if (typeof value !== "string") {
        throw newError(
          `Channel must be a string, but got: ${value}. See https://www.electron.build/docs/migration/v27-runtime-changes#autoupdater-channel-validated`,
          "ERR_UPDATER_INVALID_CHANNEL"
        )
      } else if (value.length === 0) {
        throw newError(
          `Channel must be not an empty string. See https://www.electron.build/docs/migration/v27-runtime-changes#autoupdater-channel-validated`,
          "ERR_UPDATER_INVALID_CHANNEL"
        )
      }
    }

    this._channel = value
    this.allowDowngrade = true
  }

  private _maxUpdateInfoSize: number | null = null
  // `maxUpdateInfoSize` of the publish configuration the provider was created from (app-update.yml or setFeedURL), checked when used
  private publishConfigMaxUpdateInfoSize: unknown = undefined

  /**
   * The largest channel file (`latest*.yml`) read, in bytes. A larger one fails the update check with `ERR_UPDATER_RESPONSE_TOO_LARGE`.
   * Release feeds and provider API responses (release listings and lookups) are not limited. A positive integer, or `0` for no
   * limit; anything else throws `ERR_UPDATER_INVALID_MAX_UPDATE_INFO_SIZE`.
   *
   * Overrides `maxUpdateInfoSize` of the publish configuration (`app-update.yml`, or the options given to `setFeedURL`), whose default
   * is 10 MiB. `null` (the default) uses the publish configuration.
   */
  get maxUpdateInfoSize(): number | null {
    return this._maxUpdateInfoSize
  }

  set maxUpdateInfoSize(value: number | null) {
    if (value != null && !isValidMaxUpdateInfoSize(value)) {
      throw newError(
        `maxUpdateInfoSize must be a positive integer (bytes) or 0 for no limit, but got: ${typeof value === "number" ? value : typeof value}`,
        "ERR_UPDATER_INVALID_MAX_UPDATE_INFO_SIZE"
      )
    }
    this._maxUpdateInfoSize = value
  }

  /**
   * The Ed25519 public key(s) (PEM or base64 SPKI) trusted to have signed the update manifest — the
   * install's trust list. A single string or an array of keys; a manifest is accepted when any listed key
   * validates one of its signatures. When it holds a key, overrides the `updateManifestPublicKey` value
   * embedded in `app-update.yml`; `null` or `undefined`, an empty or blank string, and an array of such strings count as not set.
   * Any other value, such as the `Buffer` that `fs.readFileSync` returns for a key file or a `KeyObject`, fails the update check. So does
   * a key that is not an Ed25519 public key, such as a private key, even next to a key that would verify the manifest.
   *
   * When at least one key is available (here or in config) the manifest signature is enforced and a
   * download will not start unless verification succeeds. When no key is available (none here, and no
   * `app-update.yml` or none in it), verification is skipped and a one-time warning is logged. An `app-update.yml`
   * that cannot be read for any reason other than not existing, or that does not parse to a mapping, fails the update check, and so does one
   * whose `updateManifestPublicKey` holds no key, or a key that is not an Ed25519 public key.
   */
  updateManifestPublicKey: string | Array<string> | null = null

  /**
   * Headers for update checks and downloads. They override the updater's defaults, including a provider's extra download headers.
   * Headers a provider sets for its own update info requests and the `Accept` and `Range` of differential downloads take precedence.
   *
   * Set an entry to `null` or `undefined` to omit that header (case-insensitive) wherever a value would override it. An empty string
   * sends an empty value. Omitting `User-Agent` restores the default (`electron-builder`). The HTTP executor always sets
   * `Cache-Control: no-cache` for update checks and downloads. Without `x-user-staging-id`, staged rollouts still use the local
   * `.updaterId`. Set `requestHeaders` to `null` to restore the defaults.
   * @example autoUpdater.requestHeaders = { "x-user-staging-id": null }
   */
  requestHeaders: { [K in keyof OutgoingHttpHeaders]: OutgoingHttpHeaders[K] | null } | null = null

  /**
   * Sets `Authorization` in {@link requestHeaders}, replacing any previous value or omission regardless of case.
   */
  addAuthHeader(token: string) {
    const headers = { ...this.requestHeaders }
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "authorization") {
        delete headers[name]
      }
    }
    headers.authorization = token
    this.requestHeaders = headers
  }

  /**
   * Required: chooses the request headers sent to another origin than the update feed (`Provider.feedBaseUrl`; for private GitHub, the
   * GitHub API), on each request and redirect there. It gets the lowercase names of the request headers about to be sent (never their
   * values) and the hop (`from`, the URL the headers are meant for, and `to`, the URL on the other origin), and returns the names of the ones
   * to send. Headers omitted through {@link requestHeaders} are already absent. The feed's own origin gets every remaining header without
   * asking it. A header the callback leaves out, such as `Authorization` from `addAuthHeader`, a custom header or `x-user-staging-id`,
   * stays on the original origin. The headers the updater builds for each request itself (the default `User-Agent`, `Cache-Control`,
   * the `Accept` it sets and `Range`) are sent whatever the callback returns.
   *
   * Without a function, `checkForUpdates`, `checkForUpdatesAndNotify` and `downloadUpdate` reject (and emit `error`) with
   * `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED`, also in an unpackaged run that would skip the check, and so does any request to another origin, such as those of the install at launch of an
   * update marked for the next launch: set it before the app is `ready`. A throw, or a result that is not an array of strings, fails that
   * request with `ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS`.
   *
   * @example autoUpdater.crossOriginHeaders = () => [] // none of them
   * @example autoUpdater.crossOriginHeaders = (headerNames, hop) => (hop.to.origin === "https://cdn.example.com" ? headerNames.filter(it => it === "x-tenant") : [])
   */
  crossOriginHeaders: CrossOriginHeadersCallback | null = null

  // the update feed (Provider.feedBaseUrl) of the last update check, null before the first one
  private feedBaseUrl: URL | null = null
  // the update feed of the update being downloaded, null while none is: a check of another feed (after setFeedURL) can run meanwhile
  private downloadFeedBaseUrl: URL | null = null

  // the updater's executor, provider requests and downloads ask the app's crossOriginHeaders through it, at each hop
  // Dropped headers are announced once per origin, names and origins only (never a value): a host or CDN that starts redirecting to a new
  // origin shows up in the log
  private readonly crossOriginHeaderPolicy: CrossOriginHeaderPolicy = createCrossOriginHeaderPolicy(
    () => this.crossOriginHeaders,
    (headerNames, hop) =>
      this.limitedLogger(`cross-origin-headers-dropped ${hop.to.origin}`).warn(
        `autoUpdater.crossOriginHeaders left out ${[...headerNames].sort().join(", ")} for the request from ${hop.from.origin} to ${hop.to.origin}, another origin than the update feed, so they are not sent there. ` +
          `If that server needs one, keep it for that origin (hop.to.origin) in the callback, or serve the update files from the feed origin. ${CROSS_ORIGIN_HEADERS_DOCS}`
      )
  )

  // Unset or not a function: what `subject` starts rejects before any request, and emits `error`
  private checkCrossOriginHeadersConfigured(subject: string): Error | null {
    if (typeof this.crossOriginHeaders === "function") {
      return null
    }
    const error = crossOriginHeadersNotConfiguredError(subject)
    this.dispatchError(error)
    return error
  }

  // per updater instance, so several updaters (and tests) keep their own counts
  private readonly logLimiter = new LogLimiter()

  /**
   * The current logger (`this.logger`, whichever one is set at call time), emitting at most `max` times per `key`
   * for this updater instance. The counting stays here: a logger supplied through `autoUpdater.logger` is called
   * exactly as before and does not need to support anything beyond {@link Logger}.
   * @internal
   */
  protected limitedLogger(key: string, max = 1): LimitedLogger<Logger> {
    // the app's own logger, made non-throwing but not `this.log`: a logger without `debug()` must not use up the quota on debug calls
    return this.logLimiter.wrap(() => nonThrowingAppLogger(this._logger), { key, max })
  }

  /**
   * Emits `download-progress`. It runs inside download streams and response handlers: a listener that throws is logged and ignored,
   * and the download goes on. Each listener is called on its own, so a listener that throws does not keep progress from the ones after it.
   * @internal
   */
  protected emitDownloadProgress(info: ProgressInfo): void {
    // raw listeners, so that a `once` listener still removes itself
    for (const listener of this.rawListeners(DOWNLOAD_PROGRESS)) {
      try {
        listener.call(this, info)
      } catch (e: unknown) {
        try {
          this.limitedLogger("download-progress-listener-error").error(
            `A "${DOWNLOAD_PROGRESS}" listener threw, the download continues (further listener errors are not logged): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`
          )
        } catch (_ignored) {
          // a throwing logger must not break the download either
        }
      }
    }
  }

  // noinspection JSMethodCanBeStatic,JSUnusedGlobalSymbols
  get netSession(): Session {
    return getNetSession()
  }

  // the logger the app set, handed back unchanged by the `logger` getter (e.g. `autoUpdater.logger.transports` of electron-log)
  private _logger: Logger = console
  private _log: NonThrowableLogger = nonThrowingLogger(console)

  /**
   * The app's logger (see {@link logger}) wrapped so that logging never throws and `debug` is always present.
   * Use this, not `logger`, for logging inside updater code (including subclasses), so a throwing logger cannot interrupt the update logic.
   */
  get log(): NonThrowableLogger {
    return this._log
  }

  /**
   * The logger. You can pass [electron-log](https://github.com/megahertz/electron-log), [winston](https://github.com/winstonjs/winston) or another logger with the following interface: `{ info(), warn(), error() }`.
   * Set it to `null` if you would like to disable a logging feature.
   */
  get logger(): Logger | null {
    return this._logger
  }

  set logger(value: Logger | null) {
    this._logger = value == null ? new NoOpLogger() : value
    this._log = nonThrowingLogger(this._logger)
  }

  // noinspection JSUnusedGlobalSymbols
  /**
   * For type safety you can use signals, e.g. `autoUpdater.signals.updateDownloaded(() => {})` instead of `autoUpdater.on('update-available', () => {})`
   */
  readonly signals = new UpdaterSignal(this)

  private _appUpdateConfigPath: string | null = null

  // noinspection JSUnusedGlobalSymbols
  /**
   * test only
   * @private
   */
  set updateConfigPath(value: string | null) {
    this.clientPromise = null
    this._appUpdateConfigPath = value
    this.configOnDisk = new Lazy<any>(() => this.loadUpdateConfig())
  }

  protected _verifyUpdateFile: VerifyUpdateFile = DEFAULT_VERIFY_UPDATE_FILE

  /**
   * Allows developer to set custom logic for verifying an update file before it is allowed to become installable.
   * When the verification fails, the file is deleted and electron-updater emits an `ERR_UPDATER_INVALID_UPDATE_FILE` error.
   * The default behavior is a stub – immediately succeeds.
   *
   * It runs on every path that can lead to an install:
   * - right after a fresh download, while the file still sits under a temporary name and before it is renamed into the
   *   updater cache under its real filename, so an unverified file can never be executed under its real name;
   * - when an update is reused from the cache in the same or a later session;
   * - before an install-on-next-launch spawns the cached installer (see {@link BaseUpdater}).
   *
   * The custom logic gets `updateFilePath` (the file to verify), `originalUpdateFileName` (its real filename),
   * and `updateInfo` (the update metadata, including the expected version).
   * The hook also receives `packageFilePath` for an NSIS web installer package and `cancellationToken` when verifying a download.
   *
   * Assigning `null` restores the default stub.
   */
  get verifyUpdateFile(): VerifyUpdateFile {
    return this._verifyUpdateFile
  }

  set verifyUpdateFile(value: VerifyUpdateFile | null | undefined) {
    this._verifyUpdateFile = value ?? DEFAULT_VERIFY_UPDATE_FILE
  }

  protected _isUpdateSupported: VerifyUpdateSupport = updateInfo => this.checkIfUpdateSupported(updateInfo)

  /**
   * Allows developer to override default logic for determining if an update is supported.
   * The default logic compares the `UpdateInfo` minimum system version against the `os.release()` with `semver` package
   */
  get isUpdateSupported(): VerifyUpdateSupport {
    return this._isUpdateSupported
  }

  set isUpdateSupported(value: VerifyUpdateSupport) {
    if (value) {
      this._isUpdateSupported = value
    }
  }

  protected _isUserWithinRollout: VerifyUpdateSupport = updateInfo => this.isStagingMatch(updateInfo)

  /**
   * Allows developer to override default logic for determining if the user is below the rollout threshold.
   * The default logic compares the staging percentage with numerical representation of user ID.
   * An override can define custom logic, or bypass it if needed.
   */
  get isUserWithinRollout(): VerifyUpdateSupport {
    return this._isUserWithinRollout
  }

  set isUserWithinRollout(value: VerifyUpdateSupport) {
    if (value) {
      this._isUserWithinRollout = value
    }
  }

  private clientPromise: Promise<Provider<any>> | null = null

  protected readonly stagingUserIdPromise = new Lazy<string>(() => this.getOrCreateStagingUserId())

  // public, allow to read old config for anyone
  /** @internal */
  configOnDisk = new Lazy<any>(() => this.loadUpdateConfig())

  private checkForUpdatesPromise: Promise<UpdateCheckResult> | null = null
  private downloadPromise: Promise<DownloadExecutorResult> | null = null

  protected readonly app: AppAdapter

  protected updateInfoAndProvider: UpdateInfoAndProvider | null = null

  /** @internal */
  readonly httpExecutor: ElectronHttpExecutor

  protected constructor(options: AllPublishOptions | null | undefined, app?: AppAdapter) {
    super()

    this.on("error", (error: Error) => {
      this.log.error(`Error: ${error.stack || error.message}`)
    })

    if (app == null) {
      this.app = new ElectronAppAdapter()
      this.httpExecutor = new ElectronHttpExecutor((authInfo, callback, requestUrl) => this.handleLoginChallenge(authInfo, callback, requestUrl), {
        crossOriginHeaderPolicy: this.crossOriginHeaderPolicy,
        isInsecureFeedAllowed: () => this.allowInsecureFeed,
      })
    } else {
      this.app = app
      this.httpExecutor = null as any
    }

    const currentVersionString = this.app.version
    const currentVersion = parseVersion(currentVersionString)
    if (currentVersion == null) {
      throw newError(`App version is not a valid semver version: "${currentVersionString}"`, "ERR_UPDATER_INVALID_VERSION")
    }
    this.currentVersion = currentVersion
    this.allowPrerelease = hasPrereleaseComponents(currentVersion)

    if (options != null) {
      this.setFeedURL(options)

      if (typeof options !== "string" && options.requestHeaders) {
        this.requestHeaders = options.requestHeaders
      }
    }
  }

  //noinspection JSMethodCanBeStatic,JSUnusedGlobalSymbols
  getFeedURL(): string | null | undefined {
    return "Deprecated. Do not use it."
  }

  /**
   * Configure update provider. If value is `string`, [GenericServerOptions](https://www.electron.build/publish#byo-generic-create-your-own) will be set with value as `url`.
   * @param options If you want to override configuration in the `app-update.yml`.
   */
  setFeedURL(options: PublishConfiguration | AllPublishOptions | string) {
    const runtimeOptions = this.createProviderRuntimeOptions()
    // https://github.com/electron-userland/electron-builder/issues/1105
    let provider: Provider<any>
    if (typeof options === "string") {
      provider = new GenericProvider({ provider: "generic", url: options }, this, {
        ...runtimeOptions,
        isUseMultipleRangeRequest: isUrlProbablySupportMultiRangeRequests(options),
      })
    } else {
      provider = createClient(options, this, runtimeOptions)
    }
    this.publishConfigMaxUpdateInfoSize = typeof options === "string" ? undefined : options.maxUpdateInfoSize
    this.clientPromise = Promise.resolve(provider)
  }

  /**
   * Asks the server whether there is an update.
   * @returns null if the updater is disabled, otherwise info about the latest version. Rejects with `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED`
   * without {@link crossOriginHeaders}, whether or not the updater is disabled.
   */
  checkForUpdates(): Promise<UpdateCheckResult | null> {
    // before isUpdaterActive: an unpackaged run without the callback reports it too, so a missing one shows up in development
    const notConfigured = this.checkCrossOriginHeadersConfigured("checkForUpdates")
    if (notConfigured != null) {
      return Promise.reject(notConfigured)
    }
    if (!this.isUpdaterActive()) {
      return Promise.resolve(null)
    }

    let checkForUpdatesPromise = this.checkForUpdatesPromise
    if (checkForUpdatesPromise != null) {
      this.log.info("Checking for update (already in progress)")
      return checkForUpdatesPromise
    }

    const nullizePromise = () => (this.checkForUpdatesPromise = null)

    this.log.info("Checking for update")
    checkForUpdatesPromise = this.doCheckForUpdates()
      .then(it => {
        nullizePromise()
        return it
      })
      .catch((e: any) => {
        nullizePromise()
        this.emit("error", e, `Cannot check for updates: ${(e.stack || e).toString()}`)
        throw e
      })

    this.checkForUpdatesPromise = checkForUpdatesPromise
    return checkForUpdatesPromise
  }

  public isUpdaterActive(): boolean {
    const isEnabled = this.app.isPackaged || this.forceDevUpdateConfig
    if (!isEnabled) {
      this.log.info("Skip checkForUpdates because application is not packed and dev update config is not forced")
      return false
    }
    return true
  }

  // noinspection JSUnusedGlobalSymbols
  checkForUpdatesAndNotify(downloadNotification?: DownloadNotification): Promise<UpdateCheckResult | null> {
    return this.checkForUpdates().then(it => {
      if (!it?.downloadPromise) {
        this.log.debug("checkForUpdatesAndNotify called, downloadPromise is null")
        return it
      }

      void it.downloadPromise.then(
        () => {
          const notificationContent = AppUpdater.formatDownloadNotification(it.updateInfo.version, this.app.name, downloadNotification)
          const ElectronNotification = require("electron").Notification
          new ElectronNotification(notificationContent).show()
        },
        () => {
          // downloadUpdate already dispatches the error event
        }
      )

      return it
    })
  }

  private static formatDownloadNotification(version: string, appName: string, downloadNotification?: DownloadNotification): DownloadNotification {
    if (downloadNotification == null) {
      downloadNotification = {
        title: "A new update is ready to install",
        body: `{appName} version {version} has been downloaded and will be automatically installed on exit`,
      }
    }
    downloadNotification = {
      title: downloadNotification.title.replace("{appName}", appName).replace("{version}", version),
      body: downloadNotification.body.replace("{appName}", appName).replace("{version}", version),
    }
    return downloadNotification
  }

  private async isStagingMatch(updateInfo: UpdateInfo): Promise<boolean> {
    // latest*.yml is parsed without a schema, so the value can be of any type. A primitive goes through Number(); a string
    // it cannot read ("10%") is read with parseFloat; a mapping or a list, whose conversion can throw, is NaN
    const rawStagingPercentage: unknown = updateInfo.stagingPercentage
    if (rawStagingPercentage == null) {
      return true
    }

    let stagingPercentage = Number.NaN
    if (typeof rawStagingPercentage === "number" || typeof rawStagingPercentage === "boolean" || typeof rawStagingPercentage === "string") {
      stagingPercentage = Number(rawStagingPercentage)
    }
    if (typeof rawStagingPercentage === "string" && Number.isNaN(stagingPercentage)) {
      stagingPercentage = Number.parseFloat(rawStagingPercentage)
      if (Number.isFinite(stagingPercentage)) {
        this.limitedLogger("staging-percentage-string").warn(
          `stagingPercentage ${inspect(rawStagingPercentage)} of the update info is not a number: it is read as ${stagingPercentage}%. ` +
            `Write it as a plain number, such as stagingPercentage: ${stagingPercentage}. ${STAGING_PERCENTAGE_DOCS}`
        )
      }
    }
    if (!Number.isFinite(stagingPercentage)) {
      this.log.warn(`Staging percentage is NaN: ${inspect(rawStagingPercentage)}`)
      return true
    }

    // convert from user 0-100 to internal 0-1
    stagingPercentage = stagingPercentage / 100

    const stagingUserId = await this.stagingUserIdPromise.value
    const val = UUID.parse(stagingUserId).readUInt32BE(12)
    const percentage = val / 0xffffffff
    this.log.info(`Staging percentage: ${stagingPercentage}, percentage: ${percentage}, user id: ${stagingUserId}`)
    return percentage < stagingPercentage
  }

  private computeFinalHeaders(headers: OutgoingHttpHeaders) {
    return mergeRequestHeaders(headers, this.requestHeaders)
  }

  private async isUpdateAvailable(updateInfo: UpdateInfo): Promise<boolean> {
    const latestVersion = parseVersion(updateInfo.version)
    if (latestVersion == null) {
      throw newError(
        `This file could not be downloaded, or the latest version (from update server) does not have a valid semver version: "${updateInfo.version}"`,
        "ERR_UPDATER_INVALID_VERSION"
      )
    }

    const currentVersion = this.currentVersion
    if (isVersionsEqual(latestVersion, currentVersion)) {
      return false
    }

    if (!(await Promise.resolve(this.isUpdateSupported(updateInfo)))) {
      return false
    }

    const isUserWithinRollout = await Promise.resolve(this.isUserWithinRollout(updateInfo))
    if (!isUserWithinRollout) {
      return false
    }

    // https://github.com/electron-userland/electron-builder/pull/3111#issuecomment-405033227
    // https://github.com/electron-userland/electron-builder/pull/3111#issuecomment-405030797
    const isLatestVersionNewer = isVersionGreaterThan(latestVersion, currentVersion)
    const isLatestVersionOlder = isVersionLessThan(latestVersion, currentVersion)

    if (isLatestVersionNewer) {
      return true
    }
    return this.allowDowngrade && isLatestVersionOlder
  }

  private checkIfUpdateSupported(updateInfo: UpdateInfo) {
    const minimumSystemVersion = updateInfo?.minimumSystemVersion
    const currentOSVersion = release()
    if (minimumSystemVersion) {
      try {
        if (isVersionLessThan(currentOSVersion, minimumSystemVersion)) {
          this.log.info(`Current OS version ${currentOSVersion} is less than the minimum OS version required ${minimumSystemVersion} for version ${currentOSVersion}`)
          return false
        }
      } catch (e: any) {
        this.log.warn(`Failed to compare current OS version(${currentOSVersion}) with minimum OS version(${minimumSystemVersion}): ${(e.message || e).toString()}`)
      }
    }
    return true
  }

  protected async getUpdateInfoAndProvider(): Promise<UpdateInfoAndProvider> {
    await this.app.whenReady()
    // allowInsecureFeed is meant for development: a packaged app that ships with it accepts tampered update information over plain http
    if (this.allowInsecureFeed && this.app.isPackaged) {
      this.limitedLogger("insecure-feed-packaged").warn(
        "autoUpdater.allowInsecureFeed is true in a packaged app: its update requests and redirects may use plain http to any host, where anyone on the network path can tamper with them. " +
          "It is meant for development only: set `autoUpdater.allowInsecureFeed = !app.isPackaged` and serve the production feed over https. " +
          "https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https"
      )
    }

    if (this.clientPromise == null) {
      this.clientPromise = this.configOnDisk.value.then(it => {
        this.publishConfigMaxUpdateInfoSize = it?.maxUpdateInfoSize
        return createClient(it, this, this.createProviderRuntimeOptions())
      })
    }

    const client = await this.clientPromise
    // before the request headers are handed over: only the feed's origin gets every one of them
    this.feedBaseUrl = feedBaseUrlOf(client)
    const stagingUserId = await this.stagingUserIdPromise.value
    client.setRequestHeaders(this.computeFinalHeaders({ "x-user-staging-id": stagingUserId }))
    // autoUpdater.maxUpdateInfoSize wins over the publish configuration, so an app can raise the limit even when its config is invalid
    let maxUpdateInfoSize = this._maxUpdateInfoSize
    if (maxUpdateInfoSize == null) {
      const configured = this.publishConfigMaxUpdateInfoSize
      if (configured == null) {
        maxUpdateInfoSize = DEFAULT_MAX_UPDATE_INFO_SIZE
      } else if (isValidMaxUpdateInfoSize(configured)) {
        maxUpdateInfoSize = configured
      } else {
        throw newError(
          `maxUpdateInfoSize in the publish configuration must be a positive integer (bytes) or 0 for no limit, but got: ${typeof configured === "number" ? configured : typeof configured}`,
          "ERR_UPDATER_INVALID_MAX_UPDATE_INFO_SIZE"
        )
      }
    }
    // a custom updateProvider that is not built on this Provider (e.g. one from another copy of electron-updater) has no setMaxUpdateInfoSize
    if (typeof Reflect.get(client, "setMaxUpdateInfoSize") === "function") {
      client.setMaxUpdateInfoSize(maxUpdateInfoSize)
    } else if (maxUpdateInfoSize !== DEFAULT_MAX_UPDATE_INFO_SIZE) {
      this.limitedLogger("max-update-info-size-not-supported").warn(
        `The custom update provider ${client.constructor.name} has no setMaxUpdateInfoSize, so maxUpdateInfoSize (${maxUpdateInfoSize} bytes) does not apply to its requests. ` +
          `Extend Provider from electron-updater to use it.`
      )
    }
    const info = await client.getLatestVersion()
    // recorded on the new result object (never on the parsed manifest, which listeners of update-available also get), so the state
    // travels with exactly the update info it was established for
    const manifestSignatureVerified = await this.verifyManifestSignature(info)
    return {
      info,
      provider: client,
      manifestSignatureVerified,
    }
  }

  /**
   * Verifies the Ed25519 signature(s) embedded in the update manifest against the configured trust list:
   * `updateManifestPublicKey` when it holds a key, else `updateManifestPublicKey` of the update config (`app-update.yml`).
   * Provider-agnostic: runs for every provider since it operates on the resolved `UpdateInfo`.
   *
   * - An `updateManifestPublicKey` that is not a string or a list of strings (a `Buffer`, a `KeyObject`, ...) → throws
   *   ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY.
   * - No key in either: no update config file (ENOENT), or a config without `updateManifestPublicKey` → verification skipped, warns once.
   * - An update config that cannot be read for any other reason, or that does not parse to a mapping → throws ERR_UPDATER_UPDATE_CONFIG_UNREADABLE.
   * - A config `updateManifestPublicKey` that holds no key (empty, or not a string or list of strings) → throws
   *   ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY.
   * - A trusted key, from either place, that is not an Ed25519 public key → throws ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY naming its
   *   position (a private key: the error of `parsePublicKey`), whatever the manifest, even next to a key that would verify it.
   * - Key(s) configured, manifest carries no signature at all → throws ERR_UPDATER_MANIFEST_NOT_SIGNED.
   * - Key(s) configured, no trusted key validates any signature → throws ERR_UPDATER_MANIFEST_SIGNATURE_INVALID.
   *
   * A manifest may carry several signatures (`signatures`, one per signing key, tagged with the key id) plus
   * the legacy single `signature`; any trusted key matching any of them is sufficient, which is what allows
   * a release to be dual-signed while installs trust `[old, new]` during key rotation. Never fails open once
   * a key is configured. A throw here propagates before any download starts (fail-closed).
   *
   * Resolves to `true` when a trusted key verified the manifest, `false` when verification was skipped (no key configured).
   */
  private async verifyManifestSignature(info: UpdateInfo): Promise<boolean> {
    // a plain property, which JavaScript can set to anything, such as the Buffer of a key file
    const runtimeKey: unknown = this.updateManifestPublicKey
    if (runtimeKey != null && !isPublicKeyText(runtimeKey)) {
      throw noManifestPublicKeyError("autoUpdater.updateManifestPublicKey", runtimeKey)
    }
    let trustedKeys = normalizePublicKeyList(this.updateManifestPublicKey)
    // where the trusted keys come from, for the errors
    let where = "autoUpdater.updateManifestPublicKey"
    if (trustedKeys.length === 0) {
      let config: unknown = null
      // why the keys the update config may hold are unknown
      let unreadable: string | null = null
      try {
        config = await this.configOnDisk.value
        if (config == null || typeof config !== "object" || Array.isArray(config)) {
          unreadable = `it is ${config == null ? "empty" : Array.isArray(config) ? "a list" : `of type ${typeof config}`}, not a mapping`
        }
      } catch (e: unknown) {
        // only a missing update config means that the app embeds no key
        if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
          unreadable = e instanceof Error ? e.message.split("\n", 1)[0] : String(e)
        }
      }
      if (unreadable != null) {
        throw newError(
          `The update config (app-update.yml) cannot be read (${unreadable}), so the update manifest keys it may hold are unknown. Refusing to update. See ${UNREADABLE_MANIFEST_KEY_DOCS}`,
          "ERR_UPDATER_UPDATE_CONFIG_UNREADABLE"
        )
      }
      if (config != null && typeof config === "object" && "updateManifestPublicKey" in config && config.updateManifestPublicKey != null) {
        where = "updateManifestPublicKey in the update config (app-update.yml)"
        const configured = config.updateManifestPublicKey
        trustedKeys = isPublicKeyText(configured) ? normalizePublicKeyList(configured) : []
        if (trustedKeys.length === 0) {
          throw noManifestPublicKeyError(where, configured)
        }
      }
    }

    if (trustedKeys.length === 0) {
      this.limitedLogger("manifest-verification-disabled").warn(
        `update manifest signature verification is disabled. Configure updateManifestPublicKey (and sign manifests at build time) to enable it. See ${SIGNED_MANIFESTS_DOCS}`
      )
      return false
    }

    // before the manifest is looked at, every entry must be an Ed25519 public key: one that is not fails the check, also next to an entry that
    // would verify the manifest
    const keys = trustedKeys.map((it, index) => {
      try {
        return parsePublicKey(it)
      } catch (e: unknown) {
        // a private key, which has an error of its own
        if (e instanceof Error && "code" in e && e.code === "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY") {
          throw e
        }
        throw newError(
          `${where} holds an entry that is not an Ed25519 public key (PEM or base64 SPKI): entry #${index + 1} of ${trustedKeys.length} (the value is not shown). Every entry must be one. Refusing to update. See ${UNREADABLE_MANIFEST_KEY_DOCS}`,
          "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY"
        )
      }
    })

    if (collectManifestSignatures(info).length === 0) {
      throw newError(
        `Update manifest for version ${info.version} is not signed, but updateManifestPublicKey is configured. Refusing to update. Sign latest*.yml at build time with the private key that matches updateManifestPublicKey. See ${SIGNED_MANIFESTS_DOCS}`,
        "ERR_UPDATER_MANIFEST_NOT_SIGNED"
      )
    }

    const result = verifyManifestSignatures(info, keys)
    if (!result.ok) {
      // `reason` is set when the manifest fails the structural checks a signed manifest must pass (e.g. an empty
      // `files` list or control characters in a signed field) — those are rejected before any key is tried.
      const cause =
        result.reason == null ? `none of the ${trustedKeys.length} trusted key(s) validates any of its signatures` : `the signed manifest is malformed (${result.reason})`
      // download URLs written into latest*.yml after signing (e.g. pre-signed URLs) are the likely cause, rather than tampering
      const blockMapUrlHint = (info.files ?? []).some(it => it?.blockMapUrl != null)
        ? " files[].blockMapUrl is covered by the signature, like files[].url, so it has to be in latest*.yml before the manifest is signed: " +
          "https://www.electron.build/docs/features/signed-update-manifests#what-is-signed"
        : ""
      // as is a stagingPercentage set or changed by hand in a signed latest*.yml, which is how staged rollouts of unsigned manifests are run
      const stagingPercentageHint =
        info.stagingPercentage == null
          ? ""
          : " stagingPercentage is covered by the signature. If it was set or changed after latest*.yml was signed, sign latest*.yml again: " +
            "https://www.electron.build/docs/features/auto-update#staged-rollouts"
      throw newError(
        `Update manifest signature verification failed for version ${info.version}: ${cause}. The update metadata may have been tampered with. Refusing to update.${blockMapUrlHint}${stagingPercentageHint} See ${SIGNED_MANIFESTS_DOCS}`,
        "ERR_UPDATER_MANIFEST_SIGNATURE_INVALID"
      )
    }

    this.log.debug(`Update manifest for version ${info.version} verified with trusted key ${result.keyId}`)
    this.log.info(`Update manifest signature verified for version ${info.version}`)
    return true
  }

  /**
   * Electron's `login` event of the update request to `requestUrl`: emitted as `login`, with the request's URL as its third argument
   * (Electron's `AuthInfo` names only the challenger's host and port). A challenge on a request whose URL cannot be determined (`null`),
   * or one emitted without a `login` listener (which logs a warning once), is cancelled: the callback is called once, without credentials, and
   * so is one whose listener throws. When no listener takes `url`, a server's challenge from another origin than the feed (see
   * {@link loginFeedUrls}) is still emitted, with a warning once: such a listener cannot tell the feed from another server, and
   * electron-updater 8 will cancel that challenge.
   * With `allowInsecureFeed`, a server's challenge on a request that is not `https` and not to a loopback host is cancelled too: nothing shows
   * that it comes from the server the credentials are meant for.
   * @internal
   */
  protected handleLoginChallenge(authInfo: AuthInfo, callback: LoginCallback, requestUrl: URL | null): void {
    if (requestUrl != null && !authInfo.isProxy && requestUrl.protocol !== "https:" && !isLoopbackHostname(requestUrl.hostname) && this.allowInsecureFeed) {
      // host and port only: the realm comes from the server
      this.limitedLogger("login-challenge-insecure").warn(
        `With allowInsecureFeed, electron-updater emits the login event for a server's authentication challenge only on an https or loopback request: ` +
          `the challenge from ${authInfo.host}:${authInfo.port} on a request that is neither https nor loopback was cancelled, as its authenticity cannot be determined. ` +
          `Serve the update feed and files over https to answer it. https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https`
      )
      callback()
      return
    }
    // no credentials: Electron cancels the authentication
    if (requestUrl == null) {
      callback()
      return
    }
    // host, port and proxy-or-server only: never the realm, which the challenger chooses
    const challenger = `the ${authInfo.isProxy ? "proxy" : "server"} ${authInfo.host}:${authInfo.port}`
    const listeners = this.listeners("login")
    if (listeners.length === 0) {
      this.limitedLogger("login-challenge-no-listener").warn(
        `${challenger} asked for credentials on an update request, and the challenge was cancelled: autoUpdater has no login listener. ` +
          `Add one that answers it, or serve the updates without authentication. ${LOGIN_MIGRATION_DOCS}`
      )
      callback()
      return
    }
    // a handler without the url parameter cannot tell the feed from another server: it still gets a server's challenge from another origin
    if (!authInfo.isProxy && listeners.every(it => it.length < 3)) {
      const feedUrls = this.loginFeedUrls()
      if (feedUrls.every(it => HttpExecutor.isCrossOrigin(it, requestUrl))) {
        const feedOrigins = [...new Set(feedUrls.map(it => it.origin))]
        this.limitedLogger("login-challenge-other-origin").warn(
          `A login challenge from ${challenger} on ${requestUrl.origin}, ${feedOrigins.length === 0 ? "before any update check" : `outside the update feed (${feedOrigins.join(", ")})`}, ` +
            `was passed to a login handler that does not take the url argument, so the handler cannot tell which origin it is answering. ` +
            `electron-updater 8, the next major version, will cancel such a challenge when no login handler takes the url argument. ` +
            `Take (authInfo, callback, url) in your login handler and call callback(username, password) only when new URL(url).origin is the origin your credentials are meant for. ${LOGIN_MIGRATION_DOCS}`
        )
      }
    }
    let isAnswered = false
    // the arguments as given: Electron cancels on a call without any
    const answer: LoginCallback = (...credentials) => {
      if (!isAnswered) {
        isAnswered = true
        callback(...credentials)
      }
    }
    try {
      this.emit("login", authInfo, answer, requestUrl.href)
    } catch {
      // a throwing handler must not stall the request; never its error's message, which could hold the credentials
      this.limitedLogger("login-listener-threw").warn(`A login listener threw for ${challenger}: the challenge was cancelled. ${LOGIN_MIGRATION_DOCS}`)
      answer()
    }
  }

  /**
   * The URLs on whose origins a server's authentication challenge reaches a `login` listener that does not take `url` without a warning (compared like the
   * request headers, see `HttpExecutor.isCrossOrigin`): the update feed (`Provider.feedBaseUrl`) of the last update check, the one of the
   * update being downloaded, and `previousBlockmapBaseUrlOverride`, the origin the old blockmap is downloaded from with every request header.
   * A channel file, download or redirect target on another origin is not on one of them.
   */
  private loginFeedUrls(): Array<URL> {
    const urls = [this.feedBaseUrl, this.downloadFeedBaseUrl].filter((it): it is URL => it != null)
    const override = this.previousBlockmapBaseUrlOverride
    if (override != null) {
      try {
        urls.push(new URL(override))
      } catch {
        // not a URL: no blockmap is downloaded from it, and a login event listener must not throw
      }
    }
    return urls
  }

  private createProviderRuntimeOptions(): ProviderRuntimeOptions {
    return {
      isUseMultipleRangeRequest: true,
      platform: this._testOnlyOptions == null ? (process.platform as ProviderPlatform) : this._testOnlyOptions.platform,
      executor: this.httpExecutor,
      crossOriginHeaderPolicy: this.crossOriginHeaderPolicy,
    }
  }

  private async doCheckForUpdates(): Promise<UpdateCheckResult> {
    this.emit("checking-for-update")

    const result = await this.getUpdateInfoAndProvider()
    const updateInfo = result.info
    if (!(await this.isUpdateAvailable(updateInfo))) {
      this.log.info(
        `Update for version ${this.currentVersion.format()} is not available (latest version: ${updateInfo.version}, downgrade is ${
          this.allowDowngrade ? "allowed" : "disallowed"
        }).`
      )
      this.emit("update-not-available", updateInfo)
      return withRemovedVersionInfo(
        {
          isUpdateAvailable: false,
          updateInfo,
        },
        this.limitedLogger("removed-version-info")
      )
    }

    this.updateInfoAndProvider = result
    this.onUpdateAvailable(updateInfo)

    const cancellationToken = new CancellationToken()
    //noinspection ES6MissingAwait
    return withRemovedVersionInfo(
      {
        isUpdateAvailable: true,
        updateInfo,
        cancellationToken,
        downloadPromise: this.autoDownload ? this.downloadUpdate(cancellationToken) : null,
      },
      this.limitedLogger("removed-version-info")
    )
  }

  protected onUpdateAvailable(updateInfo: UpdateInfo): void {
    this.log.info(
      `Found version ${updateInfo.version} (url: ${asArray(updateInfo.files)
        .map(it => urlWithoutQuery(it.url))
        .join(", ")})`
    )
    this.emit("update-available", updateInfo)
  }

  /**
   * Start downloading update manually. You can use this method if `autoDownload` option is set to `false`.
   * @returns {Promise<DownloadExecutorResult>} The downloaded files: `updateFile` is the path to the downloaded update (installer, AppImage, zip, ...),
   * `packageFile` is the path to the NSIS web installer package and is only set for web installers.
   */
  downloadUpdate(cancellationToken: CancellationToken = new CancellationToken()): Promise<DownloadExecutorResult> {
    const notConfigured = this.checkCrossOriginHeadersConfigured("downloadUpdate")
    if (notConfigured != null) {
      return Promise.reject(notConfigured)
    }
    const updateInfoAndProvider = this.updateInfoAndProvider
    if (updateInfoAndProvider == null) {
      const error = new Error("Please check update first")
      this.dispatchError(error)
      return Promise.reject(error)
    }

    if (this.downloadPromise != null) {
      this.log.info("Downloading update (already in progress)")
      return this.downloadPromise
    }

    this.log.info(
      `Downloading update from ${asArray(updateInfoAndProvider.info.files)
        .map(it => urlWithoutQuery(it.url))
        .join(", ")}`
    )
    const errorHandler = (e: Error): Error => {
      // https://github.com/electron-userland/electron-builder/issues/1150#issuecomment-436891159
      if (!(e instanceof CancellationError)) {
        try {
          this.dispatchError(e)
        } catch (nestedError: any) {
          this.log.warn(`Cannot dispatch error event: ${nestedError.stack || nestedError}`)
        }
      }

      return e
    }

    this.downloadPromise = this.doDownloadUpdate({
      updateInfoAndProvider,
      requestHeaders: this.computeRequestHeaders(updateInfoAndProvider.provider),
      cancellationToken,
      disableWebInstaller: this.disableWebInstaller,
      disableDifferentialDownload: this.disableDifferentialDownload,
    })
      .catch((e: any) => {
        throw errorHandler(e)
      })
      .finally(() => {
        this.downloadPromise = null
        this.downloadFeedBaseUrl = null
      })
    // the feed this download's requests are meant for, whichever feed a check made meanwhile uses (see loginFeedUrls), validated by the
    // check that found the update. Once doDownloadUpdate has returned: one that throws (e.g. from resolveFiles) starts no download
    // Read once and narrowed like feedBaseUrlOf: a plain-JavaScript provider's getter can throw or return no URL by now, and neither may
    // throw from downloadUpdate or reach the login event listener (the download's own requests fail on it)
    let downloadFeed: unknown = null
    try {
      downloadFeed = updateInfoAndProvider.provider.feedBaseUrl
    } catch {
      // no feed origin for this download's login challenges
    }
    this.downloadFeedBaseUrl = downloadFeed instanceof URL ? downloadFeed : null

    return this.downloadPromise
  }

  protected dispatchError(e: Error): void {
    this.emit("error", e, (e.stack || e).toString())
  }

  protected dispatchUpdateDownloaded(event: UpdateDownloadedEvent): void {
    this.emit(UPDATE_DOWNLOADED, event)
  }

  protected abstract doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions): Promise<DownloadExecutorResult>

  /**
   * Restarts the app and installs the update after it has been downloaded.
   * It should only be called after `update-downloaded` has been emitted.
   *
   * **Note:** on macOS, with `autoRunAppAfterInstall`, this closes all application windows first and only emits the `before-quit` event on `app`
   * after that, unlike a normal quit. On Windows and Linux, the events have the order of a normal quit: `before-quit` comes first.
   *
   * @param options See {@link QuitAndInstallOptions}. When omitted, the installer runs non-silent and the deferred
   * install-on-next-launch flow is not used (same behavior as before the options object was introduced).
   */
  abstract quitAndInstall(options?: QuitAndInstallOptions): void

  /**
   * Accepts the v26 positional call shape, `quitAndInstall(isSilent, isForceRunAfter)`.
   *
   * TypeScript callers get a compile error, but plain JavaScript does not: the boolean lands in the
   * destructured options parameter, every field reads back `undefined`, and the defaults silently take
   * over — so `quitAndInstall(true)` performs a NON-silent install. Warn and map instead of ignoring.
   *
   * @internal
   */
  protected normalizeQuitAndInstallOptions(options?: QuitAndInstallOptions | boolean, legacyIsForceRunAfter?: boolean): QuitAndInstallOptions {
    if (typeof options !== "boolean" && typeof legacyIsForceRunAfter !== "boolean") {
      return options ?? {}
    }
    const isSilent = typeof options === "boolean" ? options : false
    const isForceRunAfter = legacyIsForceRunAfter === true
    this.limitedLogger("positional-quit-and-install").warn(
      `quitAndInstall(isSilent, isForceRunAfter) was replaced by quitAndInstall({ isSilent, isForceRunAfter }) in electron-updater 7. ` +
        `Interpreting the positional arguments as { isSilent: ${isSilent}, isForceRunAfter: ${isForceRunAfter} }. ` +
        `This compatibility shim is removed in electron-updater 8. ` +
        `https://www.electron.build/docs/migration/v27-runtime-changes#quitandinstall-takes-an-options-object`
    )
    return { isSilent, isForceRunAfter }
  }

  private async loadUpdateConfig(): Promise<any> {
    if (this._appUpdateConfigPath == null) {
      this._appUpdateConfigPath = this.app.appUpdateConfigPath
    }
    return load(await fsExtra.readFile(this._appUpdateConfigPath, "utf-8"))
  }

  private computeRequestHeaders(provider: Provider<any>): OutgoingHttpHeaders {
    const fileExtraDownloadHeaders = provider.fileExtraDownloadHeaders
    return mergeRequestHeaders(fileExtraDownloadHeaders ?? { accept: "*/*" }, this.requestHeaders)
  }

  /**
   * Headers for a download from `url`: every one on the origin of `originUrl` (the feed, `Provider.feedBaseUrl`, by default); for another
   * origin, the ones the app's `crossOriginHeaders` keeps and the download's own (see {@link downloadOwnHeaders}).
   */
  protected downloadRequestHeaders(url: URL, downloadUpdateOptions: DownloadUpdateOptions, originUrl?: URL): OutgoingHttpHeaders {
    const feedBaseUrl = feedBaseUrlOf(downloadUpdateOptions.updateInfoAndProvider.provider)
    if (originUrl == null && HttpExecutor.isCrossOrigin(feedBaseUrl, url)) {
      this.announceCrossOriginDownload(url, feedBaseUrl)
    }
    return HttpExecutor.crossOriginHeaders(
      downloadUpdateOptions.requestHeaders,
      this.downloadOwnHeaders(downloadUpdateOptions),
      { from: originUrl ?? feedBaseUrl, to: url },
      this.crossOriginHeaderPolicy
    )
  }

  /**
   * The headers of a download the updater builds itself (see `ApiRequestOptions.ownHeaders`), sent to another origin whatever the app's
   * `crossOriginHeaders` returns: the `Accept` that {@link computeRequestHeaders} sets: `*\/*`, or the provider's own.
   */
  protected downloadOwnHeaders(downloadUpdateOptions: DownloadUpdateOptions): OutgoingHttpHeaders {
    if (acceptHeaderOf(downloadUpdateOptions.requestHeaders) == null) {
      return {}
    }
    const fileExtraDownloadHeaders = downloadUpdateOptions.updateInfoAndProvider.provider.fileExtraDownloadHeaders
    return fileExtraDownloadHeaders == null ? { accept: "*/*" } : (acceptHeaderOf(fileExtraDownloadHeaders) ?? {})
  }

  // Only names are logged (query parameter names, origins), never values. The headers left off are announced by
  // announceDroppedCrossOriginHeaders; the feed query has no option.
  private announceCrossOriginDownload(url: URL, feedBaseUrl: URL): void {
    const feedQueryNames = queryParameterNamesForLog(feedBaseUrl.search.slice(1))
    if (feedQueryNames.length !== 0) {
      this.limitedLogger("cross-origin-feed-query").warn(
        `electron-updater adds the feed URL's query string (${feedQueryNames.join(", ")}) only to URLs on the update feed's origin (${feedBaseUrl.origin}): ` +
          `not added to the download from ${url.origin}, which keeps its own query string. ` +
          `If that server needs it, serve the update files from the feed origin or use pre-signed URLs. https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin`
      )
    }
  }

  private async getOrCreateStagingUserId(): Promise<string> {
    const file = path.join(this.app.userDataPath, ".updaterId")
    try {
      const id = await fsExtra.readFile(file, "utf-8")
      if (UUID.check(id)) {
        return id
      } else {
        this.log.warn(`Staging user id file exists, but content was invalid: ${id}`)
      }
    } catch (e: any) {
      if (e.code !== "ENOENT") {
        this.log.warn(`Couldn't read staging user ID, creating a blank one: ${e}`)
      }
    }

    const id = UUID.v5(randomBytes(4096), UUID.OID)
    this.log.info(`Generated new staging user ID: ${id}`)
    try {
      await fsExtra.outputFile(file, id)
    } catch (e: any) {
      this.log.warn(`Couldn't write out staging user ID: ${e}`)
    }
    return id
  }

  /** @internal */
  get isAddNoCacheQuery(): boolean {
    // https://github.com/electron-userland/electron-builder/issues/3021
    for (const headerName of Object.keys(mergeRequestHeaders({}, this.requestHeaders))) {
      const s = headerName.toLowerCase()
      if (s === "authorization" || s === "private-token") {
        return false
      }
    }
    return true
  }

  /**
   * @private
   * @internal
   */
  _testOnlyOptions: TestOnlyUpdaterOptions | null = null

  protected async getOrCreateDownloadHelper(): Promise<DownloadedUpdateHelper> {
    let result = this.downloadedUpdateHelper
    if (result == null) {
      const dirName = (await this.configOnDisk.value).updaterCacheDirName
      if (dirName == null) {
        this.log.error("updaterCacheDirName is not specified in app-update.yml Was app build using at least electron-builder 20.34.0?")
      }
      const cacheDir = path.join(this.app.baseCachePath, dirName || this.app.name)
      this.log.debug(`updater cache dir: ${cacheDir}`)

      result = new DownloadedUpdateHelper(cacheDir, this.log)
      this.downloadedUpdateHelper = result
    }
    return result
  }

  protected async executeDownload(taskOptions: DownloadExecutorTask): Promise<DownloadExecutorResult> {
    const fileInfo = taskOptions.fileInfo
    // the file is hashed again against this checksum right before it is installed, so without one it could never be installed. Checked
    // here for every provider: the GitLab and private GitHub providers and custom ones resolve files without resolveFiles' check
    const sha512: string | undefined = fileInfo.info.sha512
    const sha2 = "sha2" in fileInfo.info ? fileInfo.info.sha2 : undefined
    if (!(typeof sha512 === "string" && sha512.length !== 0) && !(typeof sha2 === "string" && sha2.length !== 0)) {
      throw newError(
        `Update info doesn't contain a sha512 or sha2 checksum for ${urlWithoutQuery(fileInfo.info.url)}, so the update is not downloaded. ` +
          "A downloaded update is hashed again right before it is installed, against the checksum of its update info. " +
          "See https://www.electron.build/docs/migration/v27-runtime-changes#downloaded-updates-are-checked-again-before-they-are-installed",
        "ERR_UPDATER_NO_CHECKSUM"
      )
    }
    if (fileInfo.info.sha512 == null && (fileInfo.info as any).sha2 != null) {
      this.log.warn(
        "Update artifact is validated with a SHA-256 (sha2) checksum only. sha2 is deprecated, and update metadata without sha512 will be rejected (fail-closed): publish sha512, which electron-builder generates by default, by regenerating latest*.yml with a current electron-builder and not pinning electronUpdaterCompatibility to a legacy (<2.15 / 1.x) range."
      )
    }
    const downloadOptions: DownloadOptions = {
      headers: this.downloadRequestHeaders(fileInfo.url, taskOptions.downloadUpdateOptions),
      ownHeaders: this.downloadOwnHeaders(taskOptions.downloadUpdateOptions),
      cancellationToken: taskOptions.downloadUpdateOptions.cancellationToken,
      sha2: (fileInfo.info as any).sha2,
      sha512: fileInfo.info.sha512,
      maxSize: fileInfo.info.size,
    }

    if (this.listenerCount(DOWNLOAD_PROGRESS) > 0) {
      downloadOptions.onProgress = it => this.emitDownloadProgress(it)
    }

    const updateInfo = taskOptions.downloadUpdateOptions.updateInfoAndProvider.info
    const version = updateInfo.version
    const packageInfo = fileInfo.packageInfo

    const downloadedUpdateHelper = await this.getOrCreateDownloadHelper()
    const cacheDir = downloadedUpdateHelper.cacheDirForPendingUpdate
    await fsExtra.mkdir(cacheDir, { recursive: true })
    const updateFileName = getCacheUpdateFileName(taskOptions.fileInfo, taskOptions.fileExtension)
    let updateFile = path.join(cacheDir, updateFileName)
    let packageFile = packageInfo == null ? null : path.join(cacheDir, getCachePackageFileName(version, packageInfo.path))

    const pendingBlockMapFile = path.join(cacheDir, "current.blockmap")
    const cachedBlockMapFile = path.join(downloadedUpdateHelper.cacheDir, "current.blockmap")
    // `verifiedWith`: the update info and provider the file was verified against, which the install verifies it with again
    const done = async (isSaveCache: boolean, verifiedWith: UpdateInfoAndProvider) => {
      await downloadedUpdateHelper.setDownloadedFile(updateFile, packageFile, updateInfo, fileInfo, updateFileName, isSaveCache)
      downloadedUpdateHelper.setVerifiedUpdateInfoAndProvider(verifiedWith)
      // before `taskOptions.done`, which emits `update-downloaded`: the blockmap of the installed version is cached also for an app that
      // calls quitAndInstall() from that listener and exits before anything after it runs
      if (await fsExtra.pathExists(pendingBlockMapFile)) {
        await fsExtra.copyFile(pendingBlockMapFile, cachedBlockMapFile)
      } else if (!taskOptions.downloadUpdateOptions.disableDifferentialDownload) {
        // this download did not produce a blockmap, but `taskOptions.done` below refreshes the cached installer —
        // remove the cached blockmap too, so a stale one cannot sit next to a fresh file and poison the next
        // differential download with a wrong copy plan (https://github.com/electron-userland/electron-builder/issues/10097).
        // The differential downloader re-fetches the old blockmap from the server when no cached one exists.
        await fsExtra.remove(cachedBlockMapFile)
      }
      await taskOptions.done?.({
        ...updateInfo,
        downloadedFile: updateFile,
        ...(packageFile == null ? {} : { packageFile }),
      })
      return withLegacyArrayCompat(packageFile == null ? { updateFile } : { updateFile, packageFile }, this.limitedLogger("removed-download-result-array"))
    }

    const cancellationToken = taskOptions.downloadUpdateOptions.cancellationToken

    const removeFileIfAny = async () => {
      await downloadedUpdateHelper.clear().catch(() => {
        // ignore
      })
      return await fsExtra.unlink(updateFile).catch(() => {
        // ignore
      })
    }

    const verifyUpdateFile = async (fileToVerify: string) => {
      const failure = verificationFailureMessage(
        await this.verifyUpdateFile({
          updateFilePath: fileToVerify,
          originalUpdateFileName: updateFileName,
          updateInfo,
          // only offered when the companion package was actually written: `packageFile` is derived from the update
          // metadata, so it is non-null for any channel file carrying a `packages` block even on targets that never
          // download one
          packageFilePath: packageFile != null && (await fsExtra.pathExists(packageFile)) ? packageFile : undefined,
          cancellationToken,
        })
      )
      if (failure != null) {
        throw newError(`Downloaded update file ${updateFileName} failed verification: ${failure}`, "ERR_UPDATER_INVALID_UPDATE_FILE")
      }
    }

    const cachedUpdateFile = await downloadedUpdateHelper.validateDownloadedPath(updateFile, updateInfo, fileInfo)
    if (cachedUpdateFile != null) {
      updateFile = cachedUpdateFile
      // the package validated together with the cached installer, under the name it was saved with
      packageFile = downloadedUpdateHelper.packageFile
      // set when the file is the one this session already downloaded or reused and verified (a later check found the same update),
      // `null` for a file cached by an earlier launch. The file stays verified against what it was verified with: this check's update
      // info is the same, but its provider settings may not be
      const verifiedInSession = downloadedUpdateHelper.updateInfoAndProvider
      // an update downloaded by an earlier session is about to be announced as ready to install without being
      // downloaded again, so the custom verifier has to gate it here too — its only other gate is the sha512 taken
      // from the very update metadata a custom verifier exists to distrust
      try {
        await taskOptions.verifyCachedFile?.(updateFile, verifiedInSession)
        await verifyUpdateFile(updateFile)
      } catch (e: any) {
        await removeFileIfAny()
        throw e
      }
      return await done(false, verifiedInSession ?? taskOptions.downloadUpdateOptions.updateInfoAndProvider)
    }

    // a fresh download starts — drop any blockmap left over from a previous update round, so that when this round
    // does not produce a new one (e.g. the differential download is skipped), the leftover cannot be promoted to the
    // cache next to a file it does not describe
    await fsExtra.remove(pendingBlockMapFile)

    const tempUpdateFile = await createTempUpdateFile(`temp-${updateFileName}`, cacheDir, this.log)
    try {
      await taskOptions.task(tempUpdateFile, downloadOptions, packageFile, removeFileIfAny)
      // checked before verifying as well as after: verification can be arbitrarily expensive (hashing a large
      // installer, a remote attestation call), and there is no point paying for it on a download already cancelled
      if (cancellationToken.cancelled) {
        throw new CancellationError()
      }
      await verifyUpdateFile(tempUpdateFile)
      if (cancellationToken.cancelled) {
        throw new CancellationError()
      }
      // a file is made executable here, once it is verified, not inside `task`
      await taskOptions.afterVerification?.(tempUpdateFile)
      await retry(() => fsExtra.rename(tempUpdateFile, updateFile), {
        retries: 60,
        interval: 500,
        shouldRetry: (error: Error) => {
          if (error instanceof Error && /^EBUSY:/.test(error.message)) {
            return true
          }
          this.log.warn(`Cannot rename temp file to final file: ${error.message || error.stack}`)
          return false
        },
      })
    } catch (e: any) {
      await removeFileIfAny()

      if (e instanceof CancellationError) {
        this.log.info("cancelled")
        this.emit("update-cancelled", updateInfo)
      } else if (e.code === "ERR_CHECKSUM_MISMATCH") {
        // a differential-download failure never escapes the task (it falls back to a full download),
        // so a checksum mismatch here means the fully downloaded file itself failed verification
        this.log.warn(
          `sha512 checksum mismatch after full download of ${updateFileName}: the downloaded file is corrupted or the published update metadata does not match the uploaded file`
        )
      }
      throw e
    }

    this.log.info(`New version ${version} has been downloaded to ${updateFile}`)
    return await done(true, taskOptions.downloadUpdateOptions.updateInfoAndProvider)
  }
  /**
   * Logs why a differential download failed, before the full download it falls back to. Never throws: neither a throwing
   * logger nor an error that cannot be formatted may stop the fallback.
   * @internal
   */
  protected logDifferentialDownloadFallback(error: unknown): void {
    try {
      // a rejected block map is fully described by its message: one line, without a stack trace
      const isRejectedBlockMap = error instanceof Error && "code" in error && error.code === ERR_UPDATER_INVALID_BLOCKMAP
      const details = error instanceof Error ? (isRejectedBlockMap ? error.message : error.stack || String(error)) : String(error)
      this.log.error(`Cannot download differentially, fallback to full download: ${details}`)
    } catch (_ignored) {
      // a throwing logger must not stop the fallback
    }
  }

  protected async differentialDownloadInstaller(
    fileInfo: ResolvedUpdateFileInfo,
    downloadUpdateOptions: DownloadUpdateOptions,
    installerPath: string,
    provider: Provider<any>,
    oldInstallerFileName: string
  ): Promise<boolean> {
    let isOldBlockMapFromCache = false
    try {
      if (this._testOnlyOptions != null && !this._testOnlyOptions.isUseDifferentialDownload) {
        return true
      }
      // a differential download is planned against the update's size, so without a positive one no block map is worth fetching
      const newFileSize = fileInfo.info.size
      if (newFileSize == null || !Number.isSafeInteger(newFileSize) || newFileSize <= 0) {
        const size = newFileSize == null ? "unknown" : newFileSize === 0 ? "0 bytes" : `invalid (${newFileSize})`
        throw newError(`The size of the update "${urlWithoutQuery(fileInfo.url)}" is ${size}, it cannot be downloaded differentially`, ERR_UPDATER_INVALID_BLOCKMAP)
      }
      const provider = downloadUpdateOptions.updateInfoAndProvider.provider
      const override = this.previousBlockmapBaseUrlOverride
      const getBlockMapFiles = () => provider.getBlockMapFiles(fileInfo.url, this.app.version, downloadUpdateOptions.updateInfoAndProvider.info.version, override)
      let oldBlockMapUrl: URL | null
      let newBlockMapUrl: URL
      if (fileInfo.blockMapUrl == null) {
        ;[oldBlockMapUrl, newBlockMapUrl] = await getBlockMapFiles()
      } else {
        // The update manifest names the new blockmap (e.g. separately pre-signed), so a URL derived from the new file's URL is not
        // valid for the old one: the old blockmap comes from the cache, else from previousBlockmapBaseUrlOverride.
        newBlockMapUrl = fileInfo.blockMapUrl
        oldBlockMapUrl = override ? (await getBlockMapFiles())[0] : null
      }
      this.log.info(`Download block maps (old: "${oldBlockMapUrl == null ? "cache only" : urlWithoutQuery(oldBlockMapUrl)}", new: ${urlWithoutQuery(newBlockMapUrl)})`)

      // a v2 map may inflate to, and a v3 map may be, at most this many bytes; the old map is held to the new file's limit too: it has
      // ample headroom for a release of a different size
      const blockMapLimit = blockMapSizeLimit(fileInfo.info.size)
      const downloadBlockMap = async (url: URL, originUrl?: URL): Promise<Buffer> => {
        // a block map as published (gzipped JSON or binary) is never larger than the limit, so the download stops once the bytes it
        // delivers (after any Content-Encoding is decoded) pass the limit
        const data = await this.httpExecutor.downloadToBuffer(url, {
          headers: this.downloadRequestHeaders(url, downloadUpdateOptions, originUrl),
          ownHeaders: this.downloadOwnHeaders(downloadUpdateOptions),
          cancellationToken: downloadUpdateOptions.cancellationToken,
          maxSize: blockMapLimit,
        })

        if (data == null || data.length === 0) {
          throw newError(`Blockmap "${urlWithoutQuery(url)}" is empty`, ERR_UPDATER_INVALID_BLOCKMAP)
        }
        return data
      }

      // the new map must be the published one when the manifest names its sha512 (checked before it is decoded or cached for the
      // next update), and its blocks must end at the update's size (a v3 map is rejected before its records are decoded when it
      // describes a file of another size); an old map is held to the size limit and then matched to the cached installer by
      // isBlockMapOfFile
      const loadNewBlockMap = (data: Buffer): LoadedBlockMap => {
        const source = urlWithoutQuery(newBlockMapUrl)
        verifyBlockMapSha512(data, fileInfo.info.blockMapSha512, source)
        const loaded = parseBlockMapData(data, source, blockMapLimit, newFileSize)
        const end = getBlockMapEnd(loaded.map)
        if (end == null || end !== newFileSize) {
          throw newError(
            `Blockmap "${source}" does not describe the ${newFileSize}-byte update (${end == null ? "malformed" : `its blocks end at ${end}`})`,
            ERR_UPDATER_INVALID_BLOCKMAP
          )
        }
        return loaded
      }

      const downloadedUpdateHelper = await this.getOrCreateDownloadHelper()
      const downloadOptions: DifferentialDownloaderOptions = {
        newUrl: fileInfo.url,
        oldFile: path.join(downloadedUpdateHelper.cacheDir, oldInstallerFileName),
        logger: this.log,
        newFile: installerPath,
        isUseMultipleRangeRequest: provider.isUseMultipleRangeRequest,
        requestHeaders: this.downloadRequestHeaders(fileInfo.url, downloadUpdateOptions),
        cancellationToken: downloadUpdateOptions.cancellationToken,
      }

      if (this.listenerCount(DOWNLOAD_PROGRESS) > 0) {
        downloadOptions.onProgress = it => this.emitDownloadProgress(it)
      }

      // the cached file is the block map as published (gzipped JSON for v2, the binary map for v3); its first bytes tell them apart
      const saveBlockMapToCacheDir = async (blockMap: LoadedBlockMap, cacheDir: string) => {
        await fsExtra.outputFile(path.join(cacheDir, "current.blockmap"), blockMap.data)
      }

      const getBlockMapFromCacheDir = async (cacheDir: string): Promise<LoadedBlockMap | null> => {
        const blockMapFile = path.join(cacheDir, "current.blockmap")
        try {
          if (await fsExtra.pathExists(blockMapFile)) {
            return parseBlockMapData(await fsExtra.readFile(blockMapFile), blockMapFile, blockMapLimit, null)
          }
        } catch (e: any) {
          this.log.warn(`Cannot parse blockmap "${blockMapFile}", error: ${e}`)
        }
        return null
      }

      // the cached old block map is read first (no request): when it is a v3 map, only the parts of the new map that changed are
      // fetched (Range requests), else the new map is downloaded in full
      let oldBlockMapData = await getBlockMapFromCacheDir(downloadedUpdateHelper.cacheDir)
      if (oldBlockMapData != null && !(await isBlockMapOfFile(oldBlockMapData.map, downloadOptions.oldFile))) {
        // The cached blockmap is replaced when a download finishes, but NSIS replaces the cached installer only when the update is
        // installed. A release that arrives before the previous one is installed therefore finds the pending release's blockmap next
        // to the running release's installer; planning against it downloads every differential byte and then fails the sha512 check.
        // expected, and fixed by the steps below: the installed version's blockmap is fetched, or (blockMapUrl set, no override) the update is downloaded in full
        this.log.info(`Cached blockmap does not describe the cached "${oldInstallerFileName}" (malformed, or its blocks do not end at the file size): ignoring it`)
        oldBlockMapData = null
      }
      isOldBlockMapFromCache = oldBlockMapData != null
      let newBlockMapData: LoadedBlockMap | null = null
      if (oldBlockMapData?.format === "v3") {
        try {
          const fetched = await fetchBlockMapV3({
            url: newBlockMapUrl,
            oldMap: oldBlockMapData.data,
            expectedFileSize: fileInfo.info.size,
            maxBlockMapSize: blockMapLimit,
            httpExecutor: this.httpExecutor,
            requestHeaders: this.downloadRequestHeaders(newBlockMapUrl, downloadUpdateOptions),
            cancellationToken: downloadUpdateOptions.cancellationToken,
            isUseMultipleRangeRequest: provider.isUseMultipleRangeRequest,
            logger: this.log,
          })
          // the assembled map is byte-identical to the published file, so blockMapSha512 covers it like a whole download
          newBlockMapData = loadNewBlockMap(fetched.buffer)
        } catch (e: unknown) {
          // a host or CDN that mishandles Range requests, or a map that fails verification: a plain GET of the new map still
          // allows a differential update
          throwIfCancelled(e, downloadUpdateOptions.cancellationToken)
          this.log.warn(`Cannot fetch the changed parts of the block map "${urlWithoutQuery(newBlockMapUrl)}", downloading it whole: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      newBlockMapData ??= loadNewBlockMap(await downloadBlockMap(newBlockMapUrl))
      await saveBlockMapToCacheDir(newBlockMapData, downloadedUpdateHelper.cacheDirForPendingUpdate)

      if (oldBlockMapData == null) {
        if (oldBlockMapUrl == null) {
          // the full download caches the new blockmap downloaded above, so the next update can be differential
          this.log.info(
            "No cached blockmap for the old installer, and the update manifest sets blockMapUrl, so the old blockmap URL cannot be derived " +
              "(set previousBlockmapBaseUrlOverride to download it): downloading the full update"
          )
          return true
        }
        if (oldBlockMapUrl.href === newBlockMapUrl.href) {
          // The old URL is the new one with the new version replaced by the installed one: an artifact name without the version (e.g.
          // "${productName} Setup.${ext}") gives both releases the same URL, which serves the new blockmap. Planned against it, the
          // download copies the installed installer unchanged and fails the sha512 check. The new blockmap downloaded above is cached
          // with the update, so the next update can be differential.
          this.log.info(
            `No cached blockmap for the old installer, and the URL of the installed version's blockmap is the update's own ("${urlWithoutQuery(newBlockMapUrl)}") because the ` +
              "artifact name has no version: downloading the full update (add ${version} to the artifact name, or set previousBlockmapBaseUrlOverride, " +
              "to make the first update after an install differential)"
          )
          return true
        }
        this.log.info(`No cached blockmap for the old installer, downloading it from "${urlWithoutQuery(oldBlockMapUrl)}"`)
        // the old blockmap comes from previousBlockmapBaseUrlOverride when the app sets it, so that origin gets the credentials
        const oldData = await downloadBlockMap(oldBlockMapUrl, override ? new URL(override) : undefined)
        oldBlockMapData = parseBlockMapData(oldData, urlWithoutQuery(oldBlockMapUrl), blockMapLimit, null)
        if (!(await isBlockMapOfFile(oldBlockMapData.map, downloadOptions.oldFile))) {
          // e.g. a server that serves another release's blockmap under the derived name: planned against it, the download fails the sha512 check
          this.log.info(
            `The blockmap downloaded from "${urlWithoutQuery(oldBlockMapUrl)}" does not describe the cached "${oldInstallerFileName}" (malformed, or its blocks do not end at the file size): downloading the full update`
          )
          return true
        }
      }

      let oldBlockMap = oldBlockMapData.map
      let newBlockMap = newBlockMapData.map
      if (oldBlockMapData.format !== newBlockMapData.format) {
        // e.g. the first release built with a newer `blockmap` format (the new map is cached above, so the next update compares
        // maps of one format again): a v2 map carries the v3 block hashes, so the v2 side is compared by those
        try {
          if (oldBlockMapData.format === "v2") {
            oldBlockMap = blockMapV2ToV3Keys(oldBlockMap)
          } else {
            newBlockMap = blockMapV2ToV3Keys(newBlockMap)
          }
        } catch (e: unknown) {
          throw newError(
            `Block map format changed (old: ${oldBlockMapData.format}, new: ${newBlockMapData.format}) and the ${
              oldBlockMapData.format === "v2" ? "old" : "new"
            } v2 map cannot be compared with a v3 map (${e instanceof Error ? e.message : String(e)})`,
            "ERR_UPDATER_BLOCKMAP_FORMAT_CHANGED"
          )
        }
        this.log.info(`Block map format changed (old: ${oldBlockMapData.format}, new: ${newBlockMapData.format}): comparing the blocks by the v3 block hashes both maps carry`)
      }

      await new GenericDifferentialDownloader(fileInfo.info, this.httpExecutor, downloadOptions).download(oldBlockMap, newBlockMap)
      return false
    } catch (e: any) {
      // a user cancellation is not a differential failure: no fallback to a full download
      throwIfCancelled(e, downloadUpdateOptions.cancellationToken)
      if (e?.code === "ERR_CHECKSUM_MISMATCH") {
        this.log.warn(
          `sha512 checksum mismatch after differential download (old blockmap ${
            isOldBlockMapFromCache ? "was read from the local cache" : "was downloaded from the server"
          }): cached "${oldInstallerFileName}" is likely out of sync with the old blockmap, e.g. because one of them was replaced or evicted independently of the other`
        )
      }
      if (e?.code === "ERR_UPDATER_BLOCKMAP_FORMAT_CHANGED") {
        // a v2 map that cannot be compared with a v3 one, once, for the first update after the format changed: not a failure
        this.log.info(`${e.message}: downloading this update in full; the next one is differential again`)
      } else {
        this.logDifferentialDownloadFallback(e)
      }
      if (this._testOnlyOptions != null) {
        // test mode
        throw e
      }
      return true
    }
  }
}

/** A block map file as published (`data`) and decoded (`map`): `v2` is gzipped JSON, `v3` the binary range-fetchable map. */
interface LoadedBlockMap {
  readonly format: "v2" | "v3"
  readonly data: Buffer
  readonly map: BlockMap
}

/**
 * Decodes a block map file in either format; the v3 map starts with its magic, anything else is read as gzipped JSON (v2), which
 * may inflate to at most `maxSize` bytes (see `blockMapSizeLimit`). A v3 map is checked (at most `maxSize` bytes, its exact length,
 * and that it describes a file of `expectedFileSize` bytes when given) before its records are decoded.
 */
function parseBlockMapData(data: Buffer, source: string, maxSize: number, expectedFileSize: number | null): LoadedBlockMap {
  try {
    if (isBlockMapV3(data)) {
      return { format: "v3", data, map: toBlockMap(decodeBlockMapV3(data, expectedFileSize, maxSize)) }
    }
    return { format: "v2", data, map: JSON.parse(gunzipSync(data, { maxOutputLength: maxSize }).toString()) }
  } catch (e: unknown) {
    throw newError(`Cannot parse blockmap "${source}", error: ${e}`, ERR_UPDATER_INVALID_BLOCKMAP)
  }
}

/**
 * Checks `data` against the `blockMapSha512` of the update manifest, a base64 SHA-512 (the field is new, so unlike `sha512` it has no
 * legacy hex form). Nothing is checked when the manifest has none (electron-builder does not write it yet).
 */
function verifyBlockMapSha512(data: Buffer, expected: string | null | undefined, source: string): void {
  if (expected == null) {
    return
  }
  const actual = createHash("sha512").update(data).digest("base64")
  if (actual !== expected) {
    throw newError(
      `Blockmap "${source}" does not match the blockMapSha512 of the update manifest (expected ${JSON.stringify(expected)}, got ${actual})`,
      ERR_UPDATER_INVALID_BLOCKMAP
    )
  }
}

/**
 * Whether `blockMap` (parsed from the cache, so unchecked) is a well-formed blockmap whose blocks end exactly at `file`'s size.
 * A malformed map is rejected, so a corrupt cache file is replaced like a stale one. A missing file is not rejected here (the
 * differential download reports it). Releases almost always differ in size, so this catches a blockmap of another release.
 * @internal
 */
export async function isBlockMapOfFile(blockMap: unknown, file: string): Promise<boolean> {
  const end = getBlockMapEnd(blockMap)
  // a map without a single byte describes nothing, even a 0-byte file: there is no block to copy from it
  if (end == null || end === 0) {
    return false
  }
  const stat = await fsExtra.stat(file).catch(() => null)
  return stat == null || end === stat.size
}

/** @internal */
export function getCacheUpdateFileName(fileInfo: ResolvedUpdateFileInfo, fileExtension: string): string {
  // NodeJS URL doesn't decode automatically
  const urlPath = decodeURIComponent(fileInfo.url.pathname)
  const fileName = path.basename(urlPath.toLowerCase().endsWith(`.${fileExtension.toLowerCase()}`) ? urlPath : fileInfo.info.url)
  // basename(".") and basename("..") remain traversal segments. Reject them explicitly,
  // along with values that cannot be represented as a single portable filename.
  if (fileName.length === 0 || fileName === "." || fileName === ".." || fileName.includes("\0") || fileName.includes("/") || fileName.includes("\\")) {
    throw newError(`Invalid update file name: ${JSON.stringify(fileName)}`, "ERR_UPDATER_INVALID_FILE_NAME")
  }
  // the extension of the updater's type, so that the file is never named like a file of another type or one of the cache's own files
  // (update-info.json, current.blockmap)
  if (!fileName.toLowerCase().endsWith(`.${fileExtension.toLowerCase()}`)) {
    throw newError(`Invalid update file name: ${JSON.stringify(fileName)} does not end with .${fileExtension}. ${UPDATE_FILE_TYPE_HINT}`, "ERR_UPDATER_INVALID_FILE_NAME")
  }
  return fileName
}

/** @internal */
export function getCachePackageFileName(version: string, packageUrl: string): string {
  // the extension is taken from the URL path only: a query (an auth token, a pre-signed URL, Keygen's `?product=`) must not reach the
  // file name, and characters such as `?` and `:` are not allowed in a Windows file name
  let pathname: string
  try {
    pathname = new URL(packageUrl).pathname
  } catch {
    pathname = packageUrl
  }
  const extension = path.posix.extname(pathname)
  return `package-${version}${/^\.[a-z0-9]{1,8}$/i.test(extension) ? extension : ".7z"}`
}

export interface DownloadUpdateOptions {
  readonly updateInfoAndProvider: UpdateInfoAndProvider
  readonly requestHeaders: OutgoingHttpHeaders
  readonly cancellationToken: CancellationToken
  readonly disableWebInstaller?: boolean
  readonly disableDifferentialDownload?: boolean
}

function hasPrereleaseComponents(version: SemVer) {
  const versionPrereleaseComponent = getVersionPreleaseComponents(version)
  return versionPrereleaseComponent != null && versionPrereleaseComponent.length > 0
}

export interface UpdateInfoAndProvider {
  info: UpdateInfo
  provider: Provider<any>
  /**
   * Whether the signature of `info` was verified against a trusted key (`updateManifestPublicKey`) when it was fetched. Absent (or
   * `false`) when no key is configured, and for an object not made by the update check. Settings that only a signed manifest may make,
   * such as `allowCatalogSignature`, are honored only when it is `true`.
   */
  readonly manifestSignatureVerified?: boolean
}

export interface DownloadExecutorTask {
  readonly fileExtension: string
  readonly fileInfo: ResolvedUpdateFileInfo
  readonly downloadUpdateOptions: DownloadUpdateOptions
  readonly task: (destinationFile: string, downloadOptions: DownloadOptions, packageFile: string | null, removeTempDirIfAny: () => Promise<any>) => Promise<any>

  /**
   * Runs after the downloaded file passed verification and before it is renamed into the cache under its real name.
   * For anything that must not be done to a file that is still unverified — making it executable, in particular.
   */
  readonly afterVerification?: (destinationFile: string) => Promise<void>

  /**
   * Runs before an update file that is already in the cache (matched by its sha512) is reused for this update instead of being
   * downloaded. Throws to reject it, like a check `task` makes on a downloaded file. `verifiedInSession` is the update info and
   * provider the file was already verified against in this session (a later check found the same update), `null` for a file cached
   * by an earlier launch.
   */
  readonly verifyCachedFile?: (cachedFile: string, verifiedInSession: UpdateInfoAndProvider | null) => Promise<void>

  readonly done?: (event: UpdateDownloadedEvent) => Promise<any>
}

export interface DownloadNotification {
  body: string
  title: string
}

/** @private */
export interface TestOnlyUpdaterOptions {
  platform: ProviderPlatform

  isUseDifferentialDownload?: boolean
}

/**
 * Adds a warning `versionInfo` getter to an {@link UpdateCheckResult}, for plain JavaScript callers that read the
 * removed member. It returns `undefined`, as a missing property would, and names the replacement, at most once per
 * updater instance (`logger` is limited by the caller).
 *
 * Non-enumerable so the object still serializes and compares without it.
 */
function withRemovedVersionInfo(result: UpdateCheckResult, logger: LimitedLogger<Logger>): UpdateCheckResult {
  return Object.defineProperty(result, "versionInfo", {
    enumerable: false,
    configurable: true,
    get: () => {
      logger.warn(
        "UpdateCheckResult.versionInfo was removed in electron-updater 7 and reads as undefined; read updateInfo instead: `const { updateInfo } = await autoUpdater.checkForUpdates()`. " +
          "See https://www.electron.build/docs/migration/v27-runtime-changes#updatecheckresultversioninfo-is-removed"
      )
      return undefined
    },
  })
}

/**
 * Lets callers written against v26's `Array<string>` return read a {@link DownloadExecutorResult} the way they read that array:
 * `files[0]`, `files[1]` and array destructuring return `updateFile` and `packageFile`, in the order the array had, and log a warning
 * that names the replacement, at most once per updater instance (`logger` is limited by the caller). This keeps those call sites working
 * for one major while they migrate.
 *
 * There is no `length`: a numeric `length` makes an object array-like to code that handles it as an object (e.g. lodash `forEach` or
 * `size`), so `files.length` reads `undefined` and array methods are missing.
 *
 * Non-enumerable so the object still serializes and compares as a plain `{ updateFile, packageFile }`.
 */
function withLegacyArrayCompat(result: DownloadExecutorResult, logger: LimitedLogger<Logger>): DownloadExecutorResult {
  const warn = () => {
    logger.warn(
      "downloadUpdate() resolves with a DownloadExecutorResult object in electron-updater 7, not an array; indexing it ([0], [1]) or destructuring it as an array returns [updateFile, packageFile] until this compatibility shim is removed in electron-updater 8. " +
        "Replace `const [updateFile] = await downloadUpdate()` or `files[0]` with `const { updateFile } = await downloadUpdate()`, and `files[1]` with `packageFile`. " +
        "See https://www.electron.build/docs/migration/v27-runtime-changes#downloadupdate-resolves-with-a-downloadexecutorresult-object"
    )
  }
  return Object.defineProperties(result, {
    0: {
      enumerable: false,
      configurable: true,
      get: () => {
        warn()
        return result.updateFile
      },
    },
    1: {
      enumerable: false,
      configurable: true,
      get: () => {
        warn()
        return result.packageFile
      },
    },
    [Symbol.iterator]: {
      enumerable: false,
      configurable: true,
      writable: true,
      value: function* () {
        warn()
        yield result.updateFile
        if (result.packageFile != null) {
          yield result.packageFile
        }
      },
    },
  })
}
