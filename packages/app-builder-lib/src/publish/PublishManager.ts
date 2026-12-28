import {
  Arch,
  asArray,
  AsyncTaskManager,
  derivePublicKeyPem,
  exists,
  InvalidConfigurationError,
  isEmptyOrSpaces,
  isPullRequest,
  log,
  prepareFixedNameWrite,
  safeStringifyJson,
  serializeToYaml,
} from "builder-util"
import {
  BitbucketOptions,
  CancellationToken,
  computeUpdateManifestKeyId,
  GenericServerOptions,
  getS3LikeProviderBaseUrl,
  GithubOptions,
  githubTagPrefix,
  githubUrl,
  GitlabOptions,
  isLoopbackHostname,
  isValidMaxUpdateInfoSize,
  KeygenOptions,
  normalizePublicKeyList,
  Nullish,
  PublishConfiguration,
  PublishProvider,
  R2Options,
  S3Options,
  SnapStoreOptions,
} from "builder-util-runtime"
import { queryParameterNamesForLog } from "builder-util-runtime/internal"
import { isCI } from "ci-info"
import type { KeyObject } from "crypto"
import _debug from "debug"
import {
  BitbucketPublisher,
  getCiTag,
  GitHubPublisher,
  GitlabPublisher,
  KeygenPublisher,
  PublishContext,
  Publisher,
  PublishOptions,
  R2Publisher,
  S3Publisher,
  SnapStorePublisher,
  SpacesPublisher,
  UploadTask,
} from "electron-publish"
import { MultiProgress } from "electron-publish/internal"
import { readFile } from "fs/promises"
import _fsExtra from "fs-extra"
const { outputFile } = _fsExtra
import * as path from "path"
import { WriteStream as TtyWriteStream } from "tty"
import { AppInfo } from "../appInfo.js"
import { Configuration } from "../configuration.js"
import { Platform, Target, TargetSpecificOptions } from "../core.js"
import { ArtifactCreated, PlannedTargets } from "../packagerApi.js"
import { PlatformSpecificBuildOptions, UpdateManifestSigningOptions } from "../options/PlatformSpecificBuildOptions.js"
import { Packager } from "../packager.js"
import { PlatformPackager } from "../platformPackager.js"
import { missingUpdatePublisherNameError, validatePublisherNameFormat } from "../codeSign/win/publisherName.js"
import { WinPackager } from "../winPackager.js"
import { createUpdateInfoTasks, UpdateInfoFileTask, writeUpdateInfoFiles } from "./updateInfoBuilder.js"
import { findUpdaterSettingsMentions, UpdaterSettingsMentions, warnAboutUpdaterSettings } from "./updaterSettingsCheck.js"
import { resolveModule } from "../util/resolve.js"
import { expandMacro } from "../util/macroExpander.js"
import { safeStringifyConfig } from "../util/config/config.js"
import { isPlainObject } from "../util/config/fileOptions.js"
import { parseUrl } from "../util/pathManager.js"
import { isPublishForPullRequest } from "../util/flags.js"
import { BUILD_CHANGES_URL } from "../util/config/legacyOptions.js"
import { isR2FeedSupported, mayRejectR2Feed, resolveElectronUpdaterCompatibility } from "../util/electronUpdaterCompatibility.js"
import { findAppElectronUpdater } from "../util/packageMetadata.js"

const publishForPrWarning =
  "PUBLISH_FOR_PULL_REQUEST=true gives pull-request builds your publish credentials: set it only if untrusted forks cannot open pull requests against the repository " +
  "(https://circleci.com/docs/guides/integration/oss/#pass-secrets-to-builds-from-forked-pull-requests)"

const debug = _debug("electron-builder:publish")

function checkOptions(publishPolicy: any) {
  if (publishPolicy != null && publishPolicy !== "onTag" && publishPolicy !== "onTagOrDraft" && publishPolicy !== "always" && publishPolicy !== "never") {
    if (typeof publishPolicy === "string") {
      throw new InvalidConfigurationError(
        `Expected one of "onTag", "onTagOrDraft", "always", "never", but got ${JSON.stringify(
          publishPolicy
        )}.\nPlease note that publish configuration should be specified under "config"`
      )
    }
  }
}

/**
 * electron-updater adds the query string of a generic feed url (typically a token) only to requests on the feed's origin, and sends
 * another origin only the request headers the app's `autoUpdater.crossOriginHeaders` keeps. An app whose latest*.yml points downloads at
 * another origin that relies on that query gets 401/403 at update time, inside a shipped app, with nothing at build time saying why —
 * `migrate-schema` prints a similar advisory, but cannot be relied on to have been run. Only the query parameter names are logged
 * (see queryParameterNamesForLog: a value without a name is only counted), never the url or the values.
 *
 * @internal exported for tests
 */
export function warnAboutGenericFeedQuery(publishConfig: PublishConfiguration): void {
  const url = publishConfig.provider === "generic" ? (publishConfig as GenericServerOptions).url : null
  const queryStart = typeof url === "string" ? url.indexOf("?") : -1
  if (queryStart < 0) {
    return
  }
  // once per feed (the url without its query) per process — app-update.yml is written for every pack, and platforms may use different feeds
  const queryParameters = queryParameterNamesForLog(url!.slice(queryStart + 1).split("#")[0])
  log.once(`generic-feed-query:${url!.slice(0, queryStart)}`).warn(
    {
      queryParameters: queryParameters.length === 0 ? "(none)" : queryParameters.join(", "),
      solution:
        "serve the update files from the feed origin (relative files[].url, the default), use pre-signed URLs, or send the credential as a request header " +
        "(requestHeaders / addAuthHeader) that the app's autoUpdater.crossOriginHeaders keeps for the origin that needs it",
    },
    "the generic publish url has a query string. electron-updater adds the feed url's query string only to requests on the feed's origin (scheme, host and port), " +
      "such as the channel file and the relative download URLs electron-builder writes: a URL on another origin, such as an absolute download url in latest*.yml, " +
      "keeps its own query string and is requested without the feed's. The request headers from requestHeaders / addAuthHeader go to every request on the feed's origin, " +
      "and to a request or redirect to another origin only the ones the app's autoUpdater.crossOriginHeaders keeps for it. " +
      "See https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin"
  )
}

/**
 * electron-updater rejects an update request over plain http to a host that is not loopback (`ERR_UPDATER_INSECURE_FEED`) unless
 * the app sets `allowInsecureFeed`: a feed in app-update.yml that uses http (a generic or custom `url`, a github `protocol: "http"`,
 * an s3 `endpoint`) fails every update check of the shipped app. The build succeeds (the app may opt in); only the feed origin
 * is logged, never its path, query or user info.
 *
 * @internal exported for tests
 */
export function warnAboutInsecureFeed(publishConfig: PublishConfiguration): void {
  let url: unknown
  if (publishConfig.provider === "generic" || publishConfig.provider === "custom") {
    url = (publishConfig as GenericServerOptions).url
  } else if (publishConfig.provider === "github") {
    // electron-updater requests the release feed and the GitHub API with this protocol
    const options = publishConfig as GithubOptions
    url = options.protocol === "http" ? githubUrl(options) : null
  } else if (publishConfig.provider === "s3") {
    // electron-updater reads the bucket through the endpoint, unless accelerate selects the (https) accelerated endpoint
    const options = publishConfig as S3Options
    url = options.accelerate === true ? null : options.endpoint
  } else {
    return
  }
  if (typeof url !== "string") {
    return
  }
  let feed: URL
  try {
    feed = new URL(url)
  } catch {
    return
  }
  if (feed.protocol !== "http:" || isLoopbackHostname(feed.hostname)) {
    return
  }
  const origin = `${feed.protocol}//${feed.host}`
  // once per feed origin per process — app-update.yml is written for every pack
  log
    .once(`insecure-feed:${origin}`)
    .warn(
      { feed: origin, solution: "serve the updates over https; for a test server, set autoUpdater.allowInsecureFeed = !app.isPackaged in the app (dev runs only)" },
      "the update feed written to app-update.yml uses plain http. electron-updater rejects every update request over http to a host " +
        "that is not loopback (localhost, 127.0.0.0/8, ::1) with ERR_UPDATER_INSECURE_FEED, unless the app sets autoUpdater.allowInsecureFeed (meant for dev runs: autoUpdater.allowInsecureFeed = !app.isPackaged). " +
        "See https://www.electron.build/docs/migration/v27-runtime-changes#update-requests-require-https"
    )
}

// the variables resolvePublishConfigurations selects a provider by when no level configures the `publish` of a target
const PROVIDER_BY_TOKEN: ReadonlyArray<[string, PublishProvider]> = [
  ["GH_TOKEN", "github"],
  ["GITHUB_TOKEN", "github"],
  ["GITLAB_TOKEN", "gitlab"],
  ["KEYGEN_TOKEN", "keygen"],
  ["BITBUCKET_TOKEN", "bitbucket"],
]

/** The `publish` settings of one planned target, as written: target-level (the `publish` of its options) and platform-level. */
export interface PlannedPublishSettings {
  readonly targetPublish: unknown
  readonly platformPublish: unknown
  readonly isSnap: boolean
}

/**
 * Why a build that is given no publish policy looks like a release that is meant to publish: a CI tag, an npm script named `release`,
 * or a CI build with a GitHub or Bitbucket provider (`onTagOrDraft` uploads to those without a tag). `null` when none applies, or when
 * no planned target has a provider that uploads. A target's providers are selected as getPublishConfigs selects them: by its
 * target-level `publish`, else the platform-level one, else `rootPublish`; `null` at the first level that sets it selects none, and
 * when no level sets it, a token variable selects one. A `generic` server receives no uploads. A planned snap target uploads to the
 * Snap Store, its default.
 *
 * @internal exported for tests. `onCi` is ci-info's `isCI`, which ci-info reads from the environment when it is loaded.
 */
export function implicitPublishTrigger(rootPublish: unknown, onCi: boolean, planned: ReadonlyArray<PlannedPublishSettings>): string | null {
  const providers = planned
    .filter(it => !it.isSnap)
    .flatMap(it => {
      const publish = [it.targetPublish, it.platformPublish, rootPublish].find(value => value !== undefined)
      if (publish === undefined) {
        const inferred = PROVIDER_BY_TOKEN.find(([name]) => !isEmptyOrSpaces(process.env[name]))
        return inferred == null ? [] : [inferred[1]]
      }
      return publish === null ? [] : asArray(publish).map(entry => (isPlainObject(entry) ? entry.provider : entry))
    })
    .filter(it => typeof it === "string" && it !== "generic")
  // the Snap Store is the fallback of SnapTarget.findSnapPublishConfig; onTagOrDraft skips it without a tag, like every provider other
  // than GitHub and Bitbucket
  if (providers.length === 0 && !planned.some(it => it.isSnap)) {
    return null
  }

  const tag = getCiTag()
  if (tag != null) {
    return `CI tag ${tag}`
  }
  if (process.env.npm_lifecycle_event === "release") {
    return 'npm script "release"'
  }
  return onCi && providers.some(it => it === "github" || it === "bitbucket") ? "CI build" : null
}

/** Called at build start, once the configuration is loaded, for a build that is given no publish policy and is not skipped as a pull-request build. */
function warnIfImplicitPublishExpected(packager: Packager, plan: ReadonlyArray<PlannedTargets>): void {
  const trigger = implicitPublishTrigger(
    packager.config.publish,
    isCI,
    plan.flatMap(it => it.targets.map(target => ({ targetPublish: target.options?.publish, platformPublish: it.packager.platformOptions.publish, isSnap: target.name === "snap" })))
  )
  if (trigger == null) {
    return
  }
  log.once("implicit-publish").warn(
    {
      trigger,
      solution:
        "pass --publish onTag, onTagOrDraft or always (or the publish option of build()) to publish, or --publish never to build without publishing; " +
        "the publish key of the configuration only selects the providers",
    },
    "the build has a publish provider (`publish` in the configuration, a token such as GH_TOKEN, or a snap target, which publishes to the Snap Store by default) " +
      "but no publish policy, so nothing is uploaded: " +
      "since electron-builder v27, a build publishes only when --publish on the command line or the publish option of build() asks for it, " +
      `not because of a CI tag, a CI build or an npm script named release. See ${BUILD_CHANGES_URL}#implicit-publish-removed`
  )
}

export class PublishManager implements PublishContext {
  private readonly nameToPublisher = new Map<string, Promise<Publisher | null>>()

  private readonly taskManager: AsyncTaskManager

  readonly isPublish: boolean = false

  readonly progress = (process.stdout as TtyWriteStream).isTTY ? new MultiProgress() : null

  private readonly updateFileWriteTask: Array<UpdateInfoFileTask> = []

  /**
   * The scan of the first packed app of each platform of this build that ships app-update.yml and needs one, not one per arch: the archs
   * of a platform ship the same app code, but platforms may not (platform-level `files`). The warnings themselves are once per process.
   */
  private readonly updaterSettingsScans = new Map<Platform, Promise<UpdaterSettingsMentions | null>>()

  constructor(
    private readonly packager: Packager,
    private readonly publishOptions: PublishOptions,
    readonly cancellationToken: CancellationToken = packager.cancellationToken
  ) {
    checkOptions(publishOptions.publish)

    this.taskManager = new AsyncTaskManager(cancellationToken)

    const forcePublishForPr = isPublishForPullRequest()
    // the configuration is loaded when the build starts, so the check runs once the targets are planned (the publish command, which
    // uploads without a policy, plans none)
    let checkImplicitPublish = false
    if (!isPullRequest() || forcePublishForPr) {
      const publishPolicy = publishOptions.publish
      this.isPublish = publishPolicy != null && publishOptions.publish !== "never" && (publishPolicy !== "onTag" || getCiTag() != null)
      if (this.isPublish && forcePublishForPr) {
        log.warn(publishForPrWarning)
      }
      checkImplicitPublish = publishPolicy == null
    } else if (publishOptions.publish !== "never") {
      log.info(
        {
          reason: "current build is a part of pull request",
          solution: `set PUBLISH_FOR_PULL_REQUEST=true to publish pull-request builds\n${publishForPrWarning}`,
        },
        "publishing will be skipped"
      )
    }

    packager.onTargetsCreated(async plan => {
      if (checkImplicitPublish) {
        warnIfImplicitPublishExpected(packager, plan)
      }
      // the files that afterAllArtifactBuild returns are uploaded after packaging, with the root `publish` (getGlobalPublishConfigurations):
      // its macros are expanded at build start too, so that one that cannot be expanded fails the build before anything is packed or uploaded
      if (this.isPublish && packager.config.afterAllArtifactBuild != null) {
        for (const publishConfig of asArray(packager.config.publish)) {
          try {
            expandPublishConfig(typeof publishConfig === "string" ? { provider: publishConfig } : { ...publishConfig }, null, null, packager)
          } catch (e: any) {
            // expandMacro throws only InvalidConfigurationError: keep its code, and say why the root `publish` is read before anything is packed
            throw new InvalidConfigurationError(
              `${e.message}. The macros of the root \`publish\` configuration are expanded at build start when the build publishes and afterAllArtifactBuild is set, ` +
                "because the files it returns are uploaded with that configuration. See https://www.electron.build/docs/publish#publish-macros",
              e.code
            )
          }
        }
      }
      await this.requireSigningKeysForPlannedTargets(plan)
    })

    packager.onAfterPack(async event => {
      const packager = event.packager
      if (event.electronPlatformName === "darwin") {
        if (!event.targets.some(it => it.name === "dmg" || it.name === "zip")) {
          return
        }
      } else if (packager.platform === Platform.WINDOWS) {
        if (!event.targets.some(it => isSuitableWindowsTarget(it))) {
          return
        }
      }

      // app-update.yml is written for every pack, from the publish settings of the pack's targets that emit a manifest
      // (see resolvePackAppUpdatePublishConfigs) - so a manifest signed under a target-level `publish` always ships with
      // the key that verifies it, except when the pack's targets disagree about the feed (an error when publishing, a
      // warning and no app-update.yml otherwise). The signing requirement (the error when publishing, the advisory
      // otherwise) only applies when a target emits a manifest - the same per-target resolution as the build-start
      // preflight. A snap-, flatpak- or mas-only pack has none (Linux and mas are not filtered above), nor has an
      // installer whose target-level `publish` is `null` or waived.
      const { publishConfigs, emitsManifest, manifestTargetNames } = await resolvePackAppUpdatePublishConfigs(packager, event.targets, event.arch, this.isPublish)
      if (emitsManifest) {
        await packager.requireUpdateSigningKeys(this.isPublish)
      }
      const publishConfig = await createAppUpdateConfiguration(packager, publishConfigs, this.isPublish, false)
      if (publishConfig != null) {
        const resourcesDir = packager.getResourcesDir(event.appOutDir)
        await writeAppUpdateYaml(resourcesDir, publishConfig, event.appOutDir)
        await warnAboutUpdaterSettings(this.packager, manifestTargetNames.includes("rpm"), () => {
          let scan = this.updaterSettingsScans.get(packager.platform)
          if (scan == null) {
            scan = findUpdaterSettingsMentions(resourcesDir)
            this.updaterSettingsScans.set(packager.platform, scan)
          }
          return scan
        })
      }
    })

    packager.onArtifactCreated(async event => {
      const publishConfiguration = event.publishConfig
      if (publishConfiguration == null) {
        this.taskManager.addTask(this.artifactCreatedWithoutExplicitPublishConfig(event))
      } else if (this.isPublish) {
        if (debug.enabled) {
          debug(
            `artifactCreated (isPublish: ${this.isPublish}): ${safeStringifyConfig(event, new Set(["packager"]))},\n  publishConfig: ${safeStringifyConfig(publishConfiguration)}`
          )
        }
        await this.scheduleUpload(publishConfiguration, event, this.getAppInfo(event.packager))
      }
    })
  }

  /**
   * Build-start preflight: enforces update-manifest signing for every target of every platform and arch that will
   * emit update info, before anything is packed. The per-artifact check in artifactCreatedWithoutExplicitPublishConfig
   * only stops that artifact's own upload; by then an earlier target (a portable exe, another arch, another platform)
   * may already be uploading. Same resolution as the per-artifact path - target-level `publish` first, `null` means
   * none, `publishAutoUpdate: false` on every provider waives it - which stays in place for targets that do not
   * declare `writesUpdateInfo`. Each planned platform x arch is one pack, so targets of a pack that disagree about the
   * app-update.yml feed fail here too, before anything is packed (also for a prepackaged app, which has no afterPack).
   *
   * A build that does not publish (no publish policy, `never`, or a pull-request build) is checked only for the
   * platforms with `forceCodeSigning`, which requires signed manifests either way (see requireUpdateSigningKeys).
   */
  private async requireSigningKeysForPlannedTargets(plan: ReadonlyArray<PlannedTargets>): Promise<void> {
    for (const { packager, arch, targets } of plan) {
      if (!this.isPublish && !packager.forceCodeSigning) {
        continue
      }
      // resolving publish configs is async: a build cancelled meanwhile stops instead of failing on a missing key
      if (this.cancellationToken.cancelled) {
        return
      }
      const { emitsManifest } = await resolvePackAppUpdatePublishConfigs(packager, targets, arch, this.isPublish)
      if (emitsManifest && !this.cancellationToken.cancelled) {
        // requireUpdateSigningKeys enforces forceCodeSigning itself
        const signingKeys = await packager.requireUpdateSigningKeys(this.isPublish)
        const updateManifestConfig = packager.updateManifestOptions
        if (updateManifestConfig !== false) {
          checkSigningKeysTrusted(packager, signingKeys, normalizeExplicitPublicKeys(updateManifestConfig?.publicKey), true)
        }
      }
    }
  }

  private getAppInfo(platformPackager: PlatformPackager<any> | null) {
    return platformPackager == null ? this.packager.appInfo : platformPackager.appInfo
  }

  async getGlobalPublishConfigurations(): Promise<Array<PublishConfiguration> | null> {
    const publishers = this.packager.config.publish
    const publishConfigurations = await resolvePublishConfigurations(publishers, null, null, true, this.packager)
    // these uploads have no target platform, so `${os}` stays as written (see expandPublishConfig); a generic provider uploads nothing
    if (publishConfigurations?.some(it => it.provider !== "generic" && Object.values(it).some(value => typeof value === "string" && value.includes("${os}")))) {
      log.once("root-publish-os-macro").warn(
        {
          solution:
            "to upload them to a folder per OS, use ${platform} (the process.platform of the machine that runs electron-builder) or ${env.NAME} in the root `publish` configuration; " +
            "mac.publish, win.publish and linux.publish can keep ${os} for the platform artifacts",
        },
        "the root `publish` configuration contains ${os}. The files that afterAllArtifactBuild returns, and the files of `electron-builder publish`, are uploaded with it " +
          "and no target platform, so there ${os} stays as written while the other macros are expanded. See https://www.electron.build/docs/publish#publish-macros"
      )
    }
    return publishConfigurations
  }

  async scheduleUpload(publishConfig: PublishConfiguration, event: UploadTask, appInfo: AppInfo): Promise<void> {
    if (publishConfig.provider === "generic") {
      return
    }

    const publisher = await this.getOrCreatePublisher(publishConfig, appInfo)
    if (publisher == null) {
      log.debug(
        {
          file: log.filePath(event.file),
          reason: "publisher is null",
          publishConfig: safeStringifyConfig(publishConfig),
        },
        "not published"
      )
      return
    }

    const providerName = publisher.providerName
    if (this.publishOptions.publish === "onTagOrDraft" && getCiTag() == null && providerName !== "bitbucket" && providerName !== "github") {
      log.info({ file: log.filePath(event.file), reason: "current build is not for a git tag", publishPolicy: "onTagOrDraft" }, `not published to ${providerName}`)
      return
    }

    if (publishConfig.timeout) {
      event.timeout = publishConfig.timeout
    }

    this.taskManager.addTask(publisher.upload(event))
  }

  private async artifactCreatedWithoutExplicitPublishConfig(event: ArtifactCreated) {
    const platformPackager = event.packager
    const target = event.target
    const publishConfigs = await getPublishConfigs(platformPackager, target == null ? null : target.options, event.arch, this.isPublish)

    if (debug.enabled) {
      debug(`artifactCreated (isPublish: ${this.isPublish}): ${safeStringifyConfig(event, new Set(["packager"]))},\n  publishConfigs: ${safeStringifyConfig(publishConfigs)}`)
    }

    const eventFile = event.file
    if (publishConfigs == null) {
      if (this.isPublish) {
        log.debug({ file: eventFile, reason: "no publish configs" }, "not published")
      }
      return
    }

    const writesUpdateInfo =
      event.isWriteUpdateInfo === true && target != null && eventFile != null && (platformPackager.platform !== Platform.WINDOWS || isSuitableWindowsTarget(target))

    if (this.isPublish) {
      // Enforce the signing requirement before this artifact is uploaded, not only in writeUpdateInfoFiles, which runs
      // after every upload has been awaited. The build-start preflight and onAfterPack already fail early for targets
      // that declare `writesUpdateInfo`; this also covers a custom target that emits update info without declaring it.
      if (writesUpdateInfo) {
        const updateInfoConfigs = await getPublishConfigsForUpdateInfo(platformPackager, publishConfigs, event.arch)
        if (updateInfoConfigs?.some(it => it.publishAutoUpdate !== false)) {
          await platformPackager.requireUpdateSigningKeys(true)
        }
      }

      for (const publishConfig of publishConfigs) {
        if (this.cancellationToken.cancelled) {
          log.debug({ file: event.file, reason: "cancelled" }, "not published")
          break
        }

        await this.scheduleUpload(publishConfig, event, this.getAppInfo(platformPackager))
      }
    }

    if (writesUpdateInfo && !this.cancellationToken.cancelled) {
      this.taskManager.addTask(createUpdateInfoTasks(event, publishConfigs).then(it => this.updateFileWriteTask.push(...it)))
    }
  }

  private getOrCreatePublisher(publishConfig: PublishConfiguration, appInfo: AppInfo): Promise<Publisher | null> {
    // to not include token into cache key; every sensitive value is fingerprinted, so configs that differ in one get different keys
    const providerCacheKey = safeStringifyJson(publishConfig, undefined, Number.POSITIVE_INFINITY)
    let publisher = this.nameToPublisher.get(providerCacheKey)
    if (publisher == null) {
      publisher = createPublisher(this, appInfo.version, publishConfig, this.publishOptions, this.packager).then(it => {
        if (it != null) {
          log.info({ publisher: it.toString() }, "publishing")
        }
        return it
      })
      // cache the pending promise synchronously — concurrent scheduleUpload calls must share one publisher (and thus one release) instead of racing to create duplicates
      this.nameToPublisher.set(providerCacheKey, publisher)
      // on failure, evict so that a subsequent call can retry (the rejection still propagates to the caller)
      publisher.catch(() => this.nameToPublisher.delete(providerCacheKey))
    }
    return publisher
  }

  // noinspection JSUnusedGlobalSymbols
  cancelTasks() {
    this.taskManager.cancelTasks()
    this.nameToPublisher.clear()
  }

  async awaitTasks(): Promise<void> {
    await this.taskManager.awaitTasks()

    const updateInfoFileTasks = this.updateFileWriteTask
    if (this.cancellationToken.cancelled || updateInfoFileTasks.length === 0) {
      return
    }

    await writeUpdateInfoFiles(updateInfoFileTasks, this.packager, this.isPublish)
    await this.taskManager.awaitTasks()
  }
}

/**
 * The `app-update.yml` config for a single target with the given target-specific options (`null` for none): the
 * target's own publish settings when it emits a manifest under them, otherwise the platform/root ones - the rule of
 * {@link getPackAppUpdatePublishConfiguration} for a pack of one target.
 */
export async function getAppUpdatePublishConfiguration(
  packager: PlatformPackager<any>,
  targetSpecificOptions: TargetSpecificOptions | Nullish,
  arch: Arch,
  /**
   * Whether this is the publish path. Gates both publish-credential resolution and the update-manifest signing
   * requirement. The Linux targets that write `app-update.yml` into the package pass `false`, since for them
   * "validation will be done on publish step" - and that is exactly when signing is enforced too.
   */
  isPublish: boolean,
  /**
   * Set when the caller has already applied the signing requirement for the targets this config is embedded for;
   * the configs resolved here then only decide the embedded trust list, and neither enforce nor warn.
   */
  signingRequirementApplied = false
): Promise<PublishConfiguration | null> {
  const own = await getEmittingUpdateInfoPublishConfigs(packager, targetSpecificOptions, arch, isPublish)
  const publishConfigs = own ?? (await getPlatformUpdateInfoPublishConfigs(packager, arch, isPublish))
  return await createAppUpdateConfiguration(packager, publishConfigs, isPublish, own != null && !signingRequirementApplied)
}

/**
 * The `app-update.yml` config of a packed app dir, which every target built from it ships: see
 * {@link resolvePackAppUpdatePublishConfigs}. Used by the targets that (re)write the file themselves (AppImage,
 * deb/rpm/pacman), so they embed the same feed as PublishManager's afterPack handler - or, for a prepackaged app, any
 * feed at all - and do not race each other with different content.
 */
export async function getPackAppUpdatePublishConfiguration(
  packager: PlatformPackager<any>,
  targets: ReadonlyArray<Target>,
  arch: Arch,
  isPublish: boolean
): Promise<PublishConfiguration | null> {
  const { publishConfigs, emitsManifest } = await resolvePackAppUpdatePublishConfigs(packager, targets, arch, isPublish)
  return await createAppUpdateConfiguration(packager, publishConfigs, isPublish, emitsManifest)
}

/**
 * The publish configs whose first provider becomes the `app-update.yml` shared by all targets of one pack (for a
 * manifest-emitting target, the first provider that receives its manifest - see getEmittingUpdateInfoPublishConfigs):
 *
 * - the targets that emit a manifest (`writesUpdateInfo`, and on Windows an electron-updater-aware one) under their
 *   own effective publish settings - target-level `publish` first, then platform, then root - decide it;
 * - if several do, their first providers must be the same feed ({@link appUpdateFeedIdentity}: publish-only options
 *   may differ): one app dir holds one `app-update.yml`, so otherwise some installs would poll a feed that never
 *   receives their manifest. That is a configuration error;
 * - with none (a snap-only pack, or `nsis.publish: null`), it comes from the platform/root settings, including the GitHub fallback
 *   from repository info when no level configures `publish` at all.
 *
 * `emitsManifest` tells whether any target of the pack emits one, i.e. whether the signing requirement applies, and `manifestTargetNames`
 * which targets do.
 */
async function resolvePackAppUpdatePublishConfigs(
  packager: PlatformPackager<any>,
  targets: ReadonlyArray<Target>,
  arch: Arch,
  isPublish: boolean
): Promise<{ publishConfigs: Array<PublishConfiguration> | null; emitsManifest: boolean; manifestTargetNames: Array<string> }> {
  const writers: Array<{ target: Target; publishConfigs: Array<PublishConfiguration> }> = []
  for (const target of targets) {
    const publishConfigs = await getTargetManifestPublishConfigs(packager, target, arch, isPublish)
    if (publishConfigs != null) {
      writers.push({ target, publishConfigs })
    }
  }
  if (writers.length === 0) {
    return { publishConfigs: await getPlatformUpdateInfoPublishConfigs(packager, arch, isPublish), emitsManifest: false, manifestTargetNames: [] }
  }

  const embedded = appUpdateFeedIdentity(writers[0].publishConfigs[0])
  if (writers.some(it => appUpdateFeedIdentity(it.publishConfigs[0]) !== embedded)) {
    reportConflictingAppUpdateFeeds(packager, writers, arch, isPublish)
    // not publishing: no app-update.yml, the same package the error would have prevented - picking one of the feeds
    // would silently ship installs that poll a feed without their manifest
    return { publishConfigs: null, emitsManifest: true, manifestTargetNames: writers.map(it => it.target.name) }
  }

  const source = writers[0]
  if (isAppUpdateFeedMovedFromPlatformPublish(source.target.options?.publish, packager.platformOptions.publish, packager.config.publish)) {
    const key = packager.platform.buildConfigurationKey
    const feed = source.publishConfigs[0].provider
    // once per target and feed: afterPack, the build-start preflight and the targets that write app-update.yml themselves resolve the same pack
    log
      .once(`app-update-feed-moved:${source.target.name}:${embedded}`)
      .warn(
        { target: source.target.name, feed },
        `app-update.yml embeds ${feed}, the first provider in the publish settings of the ${source.target.name} target that receives the update manifest, and installed apps poll this feed. ` +
          `electron-builder 26 embedded the first provider of ${key}.publish (else of the root publish), also one with publishAutoUpdate: false, and did not read target-level publish for app-update.yml. ` +
          `To make the feed explicit, configure publish at the platform level, with the provider that receives the manifest first. See ${BUILD_CHANGES_URL}#app-updateyml-feed-follows-the-update-writing-targets`
      )
  }
  return { publishConfigs: source.publishConfigs, emitsManifest: true, manifestTargetNames: writers.map(it => it.target.name) }
}

/**
 * Whether the app-update.yml feed of a target that writes update info - the first provider of its publish settings (target-level
 * `publish`, else platform-level, else root) that receives the update manifest - differs from the first provider of the platform-level
 * `publish`, else the root one, as embedded when neither target-level `publish` nor `publishAutoUpdate: false` decides the feed. The
 * values are compared as written: nothing is resolved (no repository info, no credentials), and nothing throws.
 *
 * @internal exported for tests
 */
export function isAppUpdateFeedMovedFromPlatformPublish(targetPublish: unknown, platformPublish: unknown, rootPublish: unknown): boolean {
  const platformLevel = platformPublish !== undefined ? platformPublish : rootPublish
  const receiving = asArray(targetPublish != null ? targetPublish : platformLevel).find(it => !(isPlainObject(it) && it.publishAutoUpdate === false))
  const writtenFeed = (entry: unknown) =>
    typeof entry === "string"
      ? appUpdateFeedIdentity({ provider: entry } as PublishConfiguration)
      : isPlainObject(entry)
        ? appUpdateFeedIdentity(entry as PublishConfiguration)
        : "none"
  return writtenFeed(receiving) !== writtenFeed(asArray(platformLevel)[0])
}

/**
 * Targets of one pack resolve different app-update.yml feeds: an InvalidConfigurationError when publishing, otherwise
 * a warning that says so, so the misconfiguration surfaces before a release is built with it.
 */
function reportConflictingAppUpdateFeeds(
  packager: PlatformPackager<any>,
  writers: ReadonlyArray<{ target: Target; publishConfigs: Array<PublishConfiguration> }>,
  arch: Arch,
  isPublish: boolean
): void {
  const targets = writers.map(it => `"${it.target.name}"`).join(", ")
  const feeds = writers.map(it => `${it.target.name} -> ${it.publishConfigs[0]?.provider ?? "none"}`).join(", ")
  const problem =
    `targets ${targets} are built from the same ${packager.platform.name} ${Arch[arch]} app, which holds a single app-update.yml, ` +
    `but their publish settings resolve to different auto-update feeds (${feeds}; the first provider of each that receives the manifest is embedded)`
  const solution = `configure \`publish\` once at the platform level (\`${packager.platform.buildConfigurationKey}.publish\`) and remove the target-level overrides, or point their first providers at the same feed`
  const docs = `${BUILD_CHANGES_URL}#app-updateyml-feed-follows-the-update-writing-targets`
  if (isPublish) {
    throw new InvalidConfigurationError(`${problem}. To fix it, ${solution}. See ${docs}`)
  }

  // scoped to the platform packager (one per platform and build): afterPack and the targets writing app-update.yml themselves
  // resolve the same pack, and every arch usually repeats the same conflict - report each one once
  log
    .once(`conflicting-app-update-feeds:${feeds}`, packager)
    .warn(
      { solution, docs },
      `${problem}. No app-update.yml is written, so installed apps get neither an update feed nor the update-manifest public key. ` +
        "Publishing this configuration fails with an InvalidConfigurationError."
    )
}

// Options that only the publisher reads (the upload itself), never electron-updater, so they cannot make two otherwise
// identical first providers different feeds. Build-time-only options (credential sources, see
// BUILD_TIME_ONLY_PUBLISH_OPTIONS) are never embedded and are left out as well. Everything else is compared - including
// fields of custom providers and options such as `requestHeaders`, `token` or `private` that change how or whether the
// updater can read the feed.
const PUBLISH_ONLY_OPTIONS = new Set(["publishAutoUpdate", "timeout"])
const S3_PUBLISH_ONLY_OPTIONS = new Set(["acl", "storageClass", "encryption"])

/**
 * What makes two first providers the same app-update.yml feed: the provider and every option that decides where, or
 * how, electron-updater reads the manifest (url, bucket, region, path, owner, repo, channel, ...). Publish-only and
 * build-time-only options and unset (nullish) values are left out, and key order does not matter - so `publishAutoUpdate: true` against an
 * absent flag is the same feed, a different url or bucket is not.
 */
function appUpdateFeedIdentity(config: PublishConfiguration | Nullish): string {
  if (config == null) {
    return "null"
  }
  const isS3Like = config.provider === "s3" || config.provider === "spaces" || config.provider === "r2"
  const identity = Object.fromEntries(
    Object.entries(stripBuildTimeOnlyPublishOptions(config)).filter(
      ([key, value]) => value != null && !PUBLISH_ONLY_OPTIONS.has(key) && !(isS3Like && S3_PUBLISH_ONLY_OPTIONS.has(key))
    )
  )
  // key order does not make two configs different feeds
  return JSON.stringify(identity, (_key, value) =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, value[key]])
        )
      : value
  )
}

async function getPlatformUpdateInfoPublishConfigs(packager: PlatformPackager<any>, arch: Arch, isPublish: boolean): Promise<Array<PublishConfiguration> | null> {
  return await getPublishConfigsForUpdateInfo(packager, await getPublishConfigs(packager, null, arch, isPublish), arch)
}

/**
 * The embedded `app-update.yml` config (first provider, updater cache dir, Windows publisher name, manifest trust
 * list) for already-resolved publish configs. `requireSigning` applies the update-manifest signing requirement
 * (error when publishing, advisory otherwise) before the trust list is derived.
 */
async function createAppUpdateConfiguration(
  packager: PlatformPackager<any>,
  publishConfigs: Array<PublishConfiguration> | null,
  isPublish: boolean,
  requireSigning: boolean
): Promise<PublishConfiguration | null> {
  if (publishConfigs == null || publishConfigs.length === 0) {
    return null
  }

  let feedConfig = stripBuildTimeOnlyPublishOptions(publishConfigs[0])
  if (feedConfig.provider === "r2") {
    // the range, and the app's own electron-updater: ">=7" admits the 7.0.0 prereleases that read no r2 feed
    const updater = findAppElectronUpdater(packager.metadata, packager.devMetadata, packager.projectDir)
    if (!isR2FeedSupported(resolveElectronUpdaterCompatibility(packager.platformOptions, packager.config)) || (updater != null && mayRejectR2Feed(updater))) {
      feedConfig = r2GenericFeed(feedConfig as R2Options)
    }
  }
  const publishConfig = { ...feedConfig, updaterCacheDirName: packager.appInfo.updaterCacheDirName }
  warnAboutGenericFeedQuery(publishConfig)
  warnAboutInsecureFeed(publishConfig)

  // electron-updater fails every update check of an installed app whose app-update.yml has an invalid limit
  const maxUpdateInfoSize: unknown = publishConfig.maxUpdateInfoSize
  if (maxUpdateInfoSize != null && !isValidMaxUpdateInfoSize(maxUpdateInfoSize)) {
    throw new InvalidConfigurationError(
      `publish.maxUpdateInfoSize must be a positive integer (bytes) or 0 for no limit, but got: ${typeof maxUpdateInfoSize === "string" ? JSON.stringify(maxUpdateInfoSize) : typeof maxUpdateInfoSize === "number" ? maxUpdateInfoSize : typeof maxUpdateInfoSize}`
    )
  }

  // like updateManifestPublicKey: the opt-out marker is only ever assigned below, from win.verifyUpdateCodeSignature
  if (publishConfig.verifyUpdateCodeSignature !== undefined) {
    throw new InvalidConfigurationError("publish.verifyUpdateCodeSignature is managed by electron-builder and must not be set; configure win.verifyUpdateCodeSignature instead")
  }
  if (packager.platform === Platform.WINDOWS) {
    await applyUpdateCodeSignatureVerification(packager as WinPackager, publishConfig)
  }

  // Embed the update-manifest trust list so the updater can verify signed manifests. An explicit
  // `publicKey` list wins as-is; otherwise the public half of every configured signing key is derived
  // so the user only manages the secrets. One key is written as a plain string (byte-identical to the
  // single-key format), several as a YAML list.
  const updateManifestConfig = packager.updateManifestOptions
  // `updateManifestPublicKey` is only ever assigned right below, on this fresh copy, so a value that is
  // already present can only have come from the user's `publish` configuration. Rejecting it (rather than
  // taking it as-is) keeps the trust list on the single validated path and stops a stale hand-copied key
  // from silently shadowing the derived one.
  if (publishConfig.updateManifestPublicKey != null) {
    throw new InvalidConfigurationError("publish.updateManifestPublicKey is managed by electron-builder and must not be set; configure updateManifest.publicKey instead")
  }
  // The very same keys updateInfoBuilder signs `latest*.yml` with, so env-var-only signing
  // (no `updateManifest` config block) embeds the matching public keys too, and the two sides
  // cannot disagree about whether signing is enabled.
  // Whether the requirement applies was decided by the caller from the manifest-emitting targets (a publish target
  // with `publishAutoUpdate: false` on every provider emits none, so it is waived there) - the trust list is still
  // embedded if keys happen to be configured. Only app-update.yml is limited to the first provider:
  // createUpdateInfoTasks writes a manifest for every configured one, so the waiver must hold for all of them.
  const signingKeys = requireSigning ? await packager.requireUpdateSigningKeys(isPublish) : await packager.updateSigningKeys.value
  // `false` is the opt-out and carries no config object to read `publicKey` from
  const explicitKeys = updateManifestConfig === false ? [] : normalizeExplicitPublicKeys(updateManifestConfig?.publicKey)
  const trustedKeys = explicitKeys.length > 0 ? explicitKeys : signingKeys.map(derivePublicKeyPem)
  if (trustedKeys.length > 0) {
    publishConfig.updateManifestPublicKey = trustedKeys.length === 1 ? trustedKeys[0] : trustedKeys
  }
  checkSigningKeysTrusted(packager, signingKeys, explicitKeys, isPublish && requireSigning)
  return publishConfig
}

/**
 * The `generic` feed electron-updater 7 reads a `provider: r2` feed as (see its providerFactory): the getS3LikeProviderBaseUrl URL
 * (`publicUrl` and `path`), without multiple range requests. electron-updater before 7.0.0-alpha.5 rejects `provider: r2`
 * (ERR_UPDATER_UNSUPPORTED_PROVIDER), and every electron-updater reads this feed. The options electron-updater reads from any feed (`channel`, `maxUpdateInfoSize`, ...) are kept.
 */
function r2GenericFeed(config: R2Options): GenericServerOptions {
  const { bucket: _bucket, accountId: _accountId, publicUrl: _publicUrl, jurisdiction: _jurisdiction, path: _path, acl: _acl, ...common } = config
  return { ...common, provider: "generic", url: getS3LikeProviderBaseUrl(config), useMultipleRangeRequest: false }
}

/**
 * The Windows publisher electron-updater verifies the Authenticode signature of NSIS updates against, written into a fresh copy of the
 * first provider's config. electron-updater 7 rejects an update when `app-update.yml` has no publisherName, so:
 *
 * - `win.verifyUpdateCodeSignature: false` writes the explicit opt-out marker (`verifyUpdateCodeSignature: false`) and no publisherName,
 *   not even a publish-level one;
 * - otherwise a publish-level publisherName (validated as a distinguished name) or the one of the signing configuration (explicit, or
 *   `CN=<common name>` of the certificate) is written, and without any the build fails ({@link missingUpdatePublisherNameError}).
 */
async function applyUpdateCodeSignatureVerification(winPackager: WinPackager, publishConfig: PublishConfiguration): Promise<void> {
  if (!winPackager.isForceCodeSigningVerification) {
    delete publishConfig.publisherName
    publishConfig.verifyUpdateCodeSignature = false
    return
  }
  if (publishConfig.publisherName != null) {
    validatePublisherNameFormat(publishConfig.publisherName, "publish.publisherName")
    if (asArray(publishConfig.publisherName).length > 0) {
      return
    }
  }
  const publisherName = await (await winPackager.signingManager.value).computedPublisherName.value
  if (publisherName == null || publisherName.length === 0) {
    throw missingUpdatePublisherNameError(winPackager.platformOptions)
  }
  publishConfig.publisherName = publisherName
}

/**
 * An explicit `updateManifest.publicKey` list that holds none of the signing keys ships an app that rejects manifests
 * signed with those keys, so every later release has to be signed by a listed key. That is a mistake unless it is a
 * deliberate cutover release: with `fail` (a publishing build whose manifest is signed) it is an error unless
 * `updateManifest.allowSigningKeyOutsideTrustList` is set; otherwise it only warns, once per process. Only key ids are
 * ever reported, never key material.
 */
function checkSigningKeysTrusted(packager: PlatformPackager<any>, signingKeys: ReadonlyArray<KeyObject>, explicitKeys: ReadonlyArray<string>, fail: boolean): void {
  checkUpdateSigningKeysTrusted(packager.platform.name, packager.updateManifestOptions, signingKeys, explicitKeys, fail)
}

/**
 * {@link checkSigningKeysTrusted} for a platform's resolved `updateManifest` options (`<platform>.updateManifest ?? updateManifest`)
 * rather than a packager, so a step outside the build (the `sign-update-manifest` CLI) refuses exactly what the build refuses.
 * @internal
 */
export function checkUpdateSigningKeysTrusted(
  platformName: string,
  updateManifestConfig: UpdateManifestSigningOptions | false | null,
  signingKeys: ReadonlyArray<KeyObject>,
  explicitKeys: ReadonlyArray<string>,
  fail: boolean
): void {
  if (signingKeys.length === 0 || explicitKeys.length === 0) {
    return
  }
  const trustedIds = explicitKeys.map(computeUpdateManifestKeyId)
  const signingIds = signingKeys.map(computeUpdateManifestKeyId)
  if (signingIds.some(id => trustedIds.includes(id))) {
    return
  }

  const allowed = updateManifestConfig !== false && updateManifestConfig?.allowSigningKeyOutsideTrustList === true
  if (fail && !allowed) {
    throw new InvalidConfigurationError(
      `none of the update-manifest signing keys (key id(s) ${signingIds.join(", ")}) is in updateManifest.publicKey (key id(s) ${trustedIds.join(", ")}) for ${platformName}. ` +
        "The app built here embeds only the listed keys, so its installs will reject manifests signed with the signing key(s) above: every later release would have to be signed by a key in updateManifest.publicKey. " +
        "Add the signing key's public key to updateManifest.publicKey, or sign with a key that is listed. " +
        "For a deliberate cutover release that hands installs over to a listed key, set updateManifest.allowSigningKeyOutsideTrustList: true. " +
        `See ${SIGNING_KEY_OUTSIDE_TRUST_LIST_DOCS}`
    )
  }
  log
    .once("update-manifest-signing-key-outside-trust-list")
    .warn(
      { platform: platformName, signingKeyIds: signingIds, trustedKeyIds: trustedIds },
      "none of the update-manifest signing keys is in updateManifest.publicKey: installs of this release will not be able to verify manifests signed with the current key(s). " +
        (allowed
          ? "Allowed by updateManifest.allowSigningKeyOutsideTrustList for a deliberate cutover release; every later release must be signed by a key in updateManifest.publicKey."
          : "Publishing a manifest signed with these keys fails: add the current public key to updateManifest.publicKey, or set updateManifest.allowSigningKeyOutsideTrustList: true for a deliberate cutover release. " +
            `See ${SIGNING_KEY_OUTSIDE_TRUST_LIST_DOCS}`)
    )
}

const SIGNING_KEY_OUTSIDE_TRUST_LIST_DOCS = "https://www.electron.build/docs/migration/v27-build-changes#signing-key-must-be-in-updatemanifestpublickey"

/**
 * Normalizes the configured `updateManifest.publicKey` (string, multi-PEM string, or array) into distinct,
 * validated Ed25519 public keys, preserving order. Duplicates and non-Ed25519 keys are configuration errors.
 * @internal
 */
export function normalizeExplicitPublicKeys(value: string | Array<string> | null | undefined): Array<string> {
  const keys = normalizePublicKeyList(value)
  const seen = new Map<string, number>()
  keys.forEach((key, index) => {
    let keyId: string
    try {
      keyId = computeUpdateManifestKeyId(key)
    } catch (e: any) {
      throw new InvalidConfigurationError(`updateManifest.publicKey #${index + 1} is not a valid Ed25519 public key: ${e.message || e}`)
    }
    const previous = seen.get(keyId)
    if (previous != null) {
      throw new InvalidConfigurationError(`updateManifest.publicKey #${index + 1} duplicates entry #${previous + 1} (key id ${keyId}). List each trusted key once.`)
    }
    seen.set(keyId, index)
  })
  return keys
}

// Publish options that only configure the build machine (credential sources, local file paths). They must never be
// embedded in app-update.yml, which ships inside every installed app.
const BUILD_TIME_ONLY_PUBLISH_OPTIONS = ["awsCredentials"] as const

export function stripBuildTimeOnlyPublishOptions<T extends PublishConfiguration>(publishConfig: T): T {
  const result = { ...publishConfig } as Record<string, unknown>
  for (const key of BUILD_TIME_ONLY_PUBLISH_OPTIONS) {
    delete result[key]
  }
  return result as T
}

/**
 * Writes `app-update.yml` into the resources directory. Untrusted files (extraResources, the app directory) were copied there before,
 * so the write is confined to `containmentRoot` by real path and replaces, rather than follows, a symlink already at the file name.
 */
export async function writeAppUpdateYaml(resourcesDir: string, publishConfig: PublishConfiguration, containmentRoot: string = resourcesDir): Promise<void> {
  const file = path.join(resourcesDir, "app-update.yml")
  await prepareFixedNameWrite(containmentRoot, file, "auto-update configuration")
  await outputFile(file, serializeToYaml(stripBuildTimeOnlyPublishOptions(publishConfig)))
}

export async function getPublishConfigsForUpdateInfo(
  packager: PlatformPackager<any>,
  publishConfigs: Array<PublishConfiguration> | null,
  arch: Arch | null
): Promise<Array<PublishConfiguration> | null> {
  if (publishConfigs === null) {
    return null
  }

  if (publishConfigs.length === 0) {
    log.debug(null, "getPublishConfigsForUpdateInfo: no publishConfigs, detect using repository info")
    // https://github.com/electron-userland/electron-builder/issues/925#issuecomment-261732378
    // default publish config is github, file should be generated regardless of publish state (user can test installer locally or manage the release process manually)
    const repositoryInfo = await packager.repositoryInfo
    debug(`getPublishConfigsForUpdateInfo: ${safeStringifyConfig(repositoryInfo)}`)
    if (repositoryInfo != null && repositoryInfo.type === "github") {
      const resolvedPublishConfig = await getResolvedPublishConfig(packager, { provider: repositoryInfo.type }, arch, false)
      if (resolvedPublishConfig != null) {
        debug(`getPublishConfigsForUpdateInfo: resolve to publish config ${safeStringifyConfig(resolvedPublishConfig)}`)
        return [resolvedPublishConfig]
      }
    }
  }
  return publishConfigs
}

async function resolveReleaseBody(packager: Packager): Promise<string | null> {
  const releaseInfo = packager.config.releaseInfo
  if (releaseInfo?.releaseNotes) {
    return releaseInfo.releaseNotes
  }
  if (releaseInfo?.releaseNotesFile) {
    try {
      return await readFile(path.resolve(packager.projectDir, releaseInfo.releaseNotesFile), "utf-8")
    } catch (e: any) {
      log.warn({ file: releaseInfo.releaseNotesFile, error: e.message }, "cannot read release notes file")
      return null
    }
  }
  try {
    return await readFile(path.resolve(packager.projectDir, "release-notes.md"), "utf-8")
  } catch {
    return null
  }
}

export async function createPublisher(
  context: PublishContext,
  version: string,
  publishConfig: PublishConfiguration,
  options: PublishOptions,
  packager: Packager
): Promise<Publisher | null> {
  const provider = publishConfig.provider
  debug(`Create publisher: ${provider}`)

  switch (provider) {
    case "github": {
      const releaseBody = await resolveReleaseBody(packager)
      const releaseName = packager.config.releaseInfo?.releaseName ?? null
      return new GitHubPublisher(context, publishConfig as GithubOptions, version, options, releaseBody, releaseName)
    }

    case "gitlab": {
      const releaseBody = await resolveReleaseBody(packager)
      const releaseName = packager.config.releaseInfo?.releaseName ?? null
      return new GitlabPublisher(context, publishConfig as GitlabOptions, version, releaseBody, releaseName)
    }

    case "keygen":
      return new KeygenPublisher(context, publishConfig as KeygenOptions, version)

    case "snapStore":
      return new SnapStorePublisher(context, publishConfig as SnapStoreOptions, { cscLink: packager.config.snapcraft?.cscLink, resourcesDir: packager.buildResourcesDir })

    case "generic":
      return null

    default: {
      const clazz = await requireProviderClass(provider, packager)
      return clazz == null ? null : new clazz(context, publishConfig)
    }
  }
}

async function requireProviderClass(provider: string, packager: { buildResourcesDir: string }): Promise<any | null> {
  switch (provider) {
    case "github":
      return GitHubPublisher

    case "gitlab":
      return GitlabPublisher

    case "generic":
      return null

    case "keygen":
      return KeygenPublisher

    case "s3":
      return S3Publisher

    case "snapStore":
      return SnapStorePublisher

    case "spaces":
      return SpacesPublisher

    case "r2":
      return R2Publisher

    case "bitbucket":
      return BitbucketPublisher

    default: {
      if (provider === "always" || provider === "onTag" || provider === "onTagOrDraft" || provider === "never") {
        throw new InvalidConfigurationError(
          `"${provider}" is a publish policy, not a publish provider: pass --publish ${provider} on the command line, or the publish option of build(). ` +
            `The publish key of the configuration selects the providers. See ${BUILD_CHANGES_URL}#implicit-publish-removed`
        )
      }
      const extensions = ["mjs", "js", "cjs"]
      const template = `electron-publisher-${provider}`
      const name = (ext: string) => `${template}.${ext}`

      const validPublisherFiles = extensions.map(ext => path.join(packager.buildResourcesDir, name(ext)))
      for (const potentialFile of validPublisherFiles) {
        if (await exists(potentialFile)) {
          // no module type: resolveModule ignores it (Node decides the format), and a Packager that has not built has no AppInfo to read it from
          const module: any = await resolveModule(undefined, potentialFile)
          return module.default || module
        }
      }
      log.error({ path: log.filePath(packager.buildResourcesDir), template, extensionsChecked: extensions }, "unable to find publish provider in build resources")
      throw new InvalidConfigurationError(`Cannot find module for publisher "${provider}" with any extension: ${extensions.join(", ")}`)
    }
  }
}

export function computeDownloadUrl(publishConfiguration: PublishConfiguration, fileName: string | null, packager: PlatformPackager<any>) {
  if (publishConfiguration.provider === "generic") {
    const baseUrlString = (publishConfiguration as GenericServerOptions).url
    if (fileName == null) {
      return baseUrlString
    }

    const baseUrl = parseUrl(baseUrlString)
    const u = new URL(baseUrl?.href ?? baseUrlString)
    u.pathname = path.posix.resolve(u.pathname || "/", encodeURI(fileName))
    return u.href
  }

  let baseUrl
  if (publishConfiguration.provider === "github") {
    const gh = publishConfiguration as GithubOptions
    baseUrl = `${githubUrl(gh)}/${gh.owner}/${gh.repo}/releases/download/${githubTagPrefix(gh)}${packager.appInfo.version}`
  } else {
    baseUrl = getS3LikeProviderBaseUrl(publishConfiguration)
  }

  if (fileName == null) {
    return baseUrl
  }
  return `${baseUrl}/${encodeURI(fileName)}`
}

export async function getPublishConfigs(
  platformPackager: PlatformPackager<any>,
  targetSpecificOptions: PlatformSpecificBuildOptions | Nullish,
  arch: Arch | null,
  errorIfCannot: boolean
): Promise<Array<PublishConfiguration> | null> {
  let publishers

  // check build.nsis (target)
  if (targetSpecificOptions != null) {
    publishers = targetSpecificOptions.publish
    // if explicitly set to null - do not publish
    if (publishers === null) {
      return null
    }
  }

  // check build.win (platform)
  if (publishers == null) {
    publishers = platformPackager.platformOptions.publish
    if (publishers === null) {
      return null
    }
  }

  if (publishers == null) {
    publishers = platformPackager.config.publish
    if (publishers === null) {
      return null
    }
  }
  return await resolvePublishConfigurations(publishers, platformPackager, arch, errorIfCannot)
}

async function resolvePublishConfigurations(
  publishers: any,
  platformPackager: PlatformPackager<any> | null,
  arch: Arch | null,
  errorIfCannot: boolean,
  fallbackPackager?: Packager
): Promise<Array<PublishConfiguration> | null> {
  if (publishers == null) {
    let serviceName: PublishProvider | null = null
    if (!isEmptyOrSpaces(process.env.GH_TOKEN) || !isEmptyOrSpaces(process.env.GITHUB_TOKEN)) {
      serviceName = "github"
    } else if (!isEmptyOrSpaces(process.env.GITLAB_TOKEN)) {
      serviceName = "gitlab"
    } else if (!isEmptyOrSpaces(process.env.KEYGEN_TOKEN)) {
      serviceName = "keygen"
    } else if (!isEmptyOrSpaces(process.env.BITBUCKET_TOKEN)) {
      serviceName = "bitbucket"
    } else if (!isEmptyOrSpaces(process.env.BT_TOKEN)) {
      throw new Error(
        "Bintray has been sunset and is no longer supported by electron-builder. Ref: https://jfrog.com/blog/into-the-sunset-bintray-jcenter-gocenter-and-chartcenter/"
      )
    }

    if (serviceName != null) {
      log.debug(null, `detect ${serviceName} as publish provider`)
      return [(await getResolvedPublishConfig(platformPackager, { provider: serviceName }, arch, errorIfCannot, fallbackPackager))!]
    }
  }

  if (publishers == null) {
    return []
  }

  debug(`Explicit publish provider: ${safeStringifyConfig(publishers)}`)
  return (await Promise.all(
    asArray(publishers).map(it => getResolvedPublishConfig(platformPackager, typeof it === "string" ? { provider: it } : it, arch, errorIfCannot, fallbackPackager))
  )) as PublishConfiguration[]
}

/**
 * The update-info publish configs `target` emits an auto-update manifest for under its own effective publish settings,
 * else `null`: target-level `publish` first, `null` means none, and `publishAutoUpdate: false` on every provider means
 * no manifest.
 */
async function getTargetManifestPublishConfigs(packager: PlatformPackager<any>, target: Target, arch: Arch, errorIfCannot: boolean): Promise<Array<PublishConfiguration> | null> {
  if (!target.writesUpdateInfo || (packager.platform === Platform.WINDOWS && !isSuitableWindowsTarget(target))) {
    return null
  }
  return await getEmittingUpdateInfoPublishConfigs(packager, target.options, arch, errorIfCannot)
}

/**
 * The update-info publish configs that receive a manifest, resolved for the given target-specific options (target,
 * then platform, then root; GitHub from repository info when none configures `publish`), or `null` when they emit
 * none: `publish: null`, or `publishAutoUpdate: false` on every provider. Providers with `publishAutoUpdate: false`
 * are left out - writeUpdateInfoFiles writes no `latest*.yml` for them - so the first provider, the one embedded in
 * app-update.yml, is always one the manifest is uploaded to.
 */
async function getEmittingUpdateInfoPublishConfigs(
  packager: PlatformPackager<any>,
  targetSpecificOptions: PlatformSpecificBuildOptions | Nullish,
  arch: Arch,
  errorIfCannot: boolean
): Promise<Array<PublishConfiguration> | null> {
  const updateInfoConfigs = await getPublishConfigsForUpdateInfo(packager, await getPublishConfigs(packager, targetSpecificOptions, arch, errorIfCannot), arch)
  const emitting = updateInfoConfigs?.filter(it => it.publishAutoUpdate !== false) ?? []
  return emitting.length === 0 ? null : emitting
}

function isSuitableWindowsTarget(target: Target) {
  if (target.name === "appx" && target.options != null && (target.options as any).electronUpdaterAware) {
    return true
  }
  return target.name === "nsis" || target.name.startsWith("nsis-")
}

function expandPublishConfig(options: any, platformPackager: PlatformPackager<any> | null, arch: Arch | null, fallbackPackager?: Packager): void {
  // without a platform packager (the root `publish` of getGlobalPublishConfigurations), the Packager's AppInfo expands the macros, as in v26,
  // except `${os}`: no platform defines it there, so it stays as written instead of failing the build (as v26 did). A build and the publish
  // command set that AppInfo; a Packager that has neither built nor published has none, and the values stay as they are
  const appInfo = fallbackPackager?._appInfo
  for (const name of Object.keys(options)) {
    const value = options[name]
    if (typeof value === "string") {
      const archValue = arch == null ? null : Arch[arch]
      const expanded = platformPackager != null ? platformPackager.expandMacro(value, archValue) : appInfo == null ? value : expandMacro(value, archValue, appInfo, { os: "${os}" })
      if (expanded !== value) {
        options[name] = expanded
      }
    }
  }
}

function isDetectUpdateChannel(platformSpecificConfiguration: PlatformSpecificBuildOptions | null, configuration: Configuration) {
  const value = platformSpecificConfiguration == null ? null : platformSpecificConfiguration.detectUpdateChannel
  return value == null ? configuration.detectUpdateChannel !== false : value
}

/** @internal */
export function parseGithubRepoShorthand(repo: string): { owner: string; repo: string } | null {
  const separator = repo.indexOf("/")
  return separator > 0 ? { owner: repo.substring(0, separator), repo: repo.substring(separator + 1) } : null
}

// the inferred repository becomes the publish/update destination and, for auto-update-capable targets, is written
// verbatim into app-update.yml inside every shipped build as its permanent update feed - so the developer has to be
// told which repository they are committing to. A repository taken from package.json "repository" is deliberate
// configuration (info); one picked up from the CI environment or .git/config is not (warn).
function logInferredUpdateFeed(
  buildId: CancellationToken,
  provider: PublishProvider,
  owner: string,
  project: string,
  source: string | undefined,
  inferredFields: Array<string>
): void {
  // scoped to the build's CancellationToken (one instance per Packager) so that a build reports a given feed once - getResolvedPublishConfig
  // is called per target and arch - without leaking state between programmatic builds running in the same process
  const limited = log.once(`inferred-update-feed:${provider}:${owner}/${project}`, buildId)

  const fields = {
    reason: `${inferredFields.join(" and ")} not specified in the publish configuration`,
    source: source ?? "unknown",
    provider,
    owner,
    ...(provider === "bitbucket" ? { slug: project } : { repo: project }),
  }
  const message =
    "update feed inferred from repository info; it will be used as the publish/update destination (written to app-update.yml in auto-update-capable targets) - specify it explicitly to be sure it stays under your control"
  if (source === "package.json") {
    limited.info(fields, message)
  } else {
    limited.warn(fields, message)
  }
}

async function getResolvedPublishConfig(
  platformPackager: PlatformPackager<any> | null,
  options: PublishConfiguration,
  arch: Arch | null,
  errorIfCannot: boolean,
  fallbackPackager?: Packager
): Promise<PublishConfiguration | GithubOptions | BitbucketOptions | GitlabOptions | null> {
  options = { ...options }
  expandPublishConfig(options, platformPackager, arch, fallbackPackager)

  const ctx = platformPackager ?? fallbackPackager!
  let channelFromAppVersion: string | null = null
  if ((options as GenericServerOptions).channel == null && isDetectUpdateChannel(platformPackager == null ? null : platformPackager.platformOptions, ctx.config)) {
    channelFromAppVersion = ctx.appInfo.channel
  }

  const provider = options.provider
  if (provider === "generic") {
    const o = options as GenericServerOptions
    if (o.url == null) {
      throw new InvalidConfigurationError(`Please specify "url" for "generic" update server`)
    }

    if (channelFromAppVersion != null) {
      ;(o as any).channel = channelFromAppVersion
    }
    return options
  }

  const providerClass = await requireProviderClass(options.provider, ctx)
  if (providerClass != null && providerClass.checkAndResolveOptions != null) {
    await providerClass.checkAndResolveOptions(options, channelFromAppVersion, errorIfCannot)
    return options
  }

  if (provider === "keygen") {
    return {
      ...options,
      platform: platformPackager?.platform.name,
    } as KeygenOptions
  }

  const isGithub = provider === "github"
  if (!isGithub && provider !== "bitbucket") {
    return options
  }

  let owner = isGithub ? (options as GithubOptions).owner : (options as BitbucketOptions).owner
  let project = isGithub ? (options as GithubOptions).repo : (options as BitbucketOptions).slug

  if (isGithub && owner == null && project != null) {
    const shorthand = parseGithubRepoShorthand(project)
    if (shorthand != null) {
      owner = shorthand.owner
      project = shorthand.repo
    }
  }

  async function getInfo() {
    const info = await ctx.repositoryInfo
    if (info != null) {
      return info
    }

    const message = `Cannot detect repository by .git/config. Please specify "repository" in the package.json (https://docs.npmjs.com/files/package.json#repository).\nPlease see https://electron.build/publish`
    if (errorIfCannot) {
      throw new Error(message)
    } else {
      log.warn(message)
      return null
    }
  }

  if (!owner || !project) {
    log.debug({ reason: "owner or project is not specified explicitly", provider, owner, project }, "calling getInfo")
    const info = await getInfo()
    if (info == null) {
      return null
    }

    const inferredFields: Array<string> = []
    if (!owner) {
      owner = info.user
      inferredFields.push("owner")
    }
    if (!project) {
      project = info.project
      inferredFields.push(isGithub ? "repo" : "slug")
    }

    logInferredUpdateFeed(ctx.cancellationToken, provider, owner, project, info.source, inferredFields)
  }

  if (isGithub) {
    if ((options as GithubOptions).token != null && !(options as GithubOptions).private) {
      log.warn('"token" specified in the github publish options. It should be used only for [setFeedURL](module:electron-updater/out/AppUpdater.AppUpdater+setFeedURL).')
    }
    //tslint:disable-next-line:no-object-literal-type-assertion
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- required by the TS 5.1 that typescript-json-schema bundles (pnpm generate:schema)
    return { owner, repo: project, ...options } as GithubOptions
  } else {
    //tslint:disable-next-line:no-object-literal-type-assertion
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- required by the TS 5.1 that typescript-json-schema bundles (pnpm generate:schema)
    return { owner, slug: project, ...options } as BitbucketOptions
  }
}
