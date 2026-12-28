import {
  Arch,
  asArray,
  AsyncTaskManager,
  ensureNotBusy,
  exists,
  spawnAndWriteWithOutput,
  generateKsuid,
  getArchSuffix,
  getPlatformIconFileName,
  InvalidConfigurationError,
  log,
  statOrNull,
  use,
  walk,
} from "builder-util"
import { CURRENT_APP_INSTALLER_FILE_NAME, CURRENT_APP_PACKAGE_FILE_NAME, deepAssign, PackageFileInfo, sleep, UUID } from "builder-util-runtime"
import _debug from "debug"

import * as path from "path"
import { Target } from "../../../core.js"
import { DesktopShortcutCreationPolicy, getEffectiveOptions } from "../../../options/CommonWindowsInstallerConfiguration.js"
import { FileAssociation } from "../../../options/FileAssociation.js"
import { chooseNotNull, clonePlainObjects, computeSafeArtifactNameIfNeeded, normalizeExt } from "../../../platformPackager.js"
import { envWithoutPublishCredentials } from "../../../util/bundledTool.js"
import { hashFile } from "../../../util/hash.js"
import { time } from "../../../util/timer.js"
import { WinPackager } from "../../../winPackager.js"
import { verifyUpdateInstallerPublisher } from "../../../codeSign/win/verifyUpdatePublisher.js"
import { archive, ArchiveOptions } from "../../archive.js"
import {
  appendBlockmap,
  BINARY_BLOCK_MAP_FORMAT,
  configureDifferentialAwareArchiveOptions,
  createBlockmap,
  createNsisWebDifferentialUpdateInfo,
  getBlockMapFormat,
  installerBlockMapOptions,
  locateArchiveHeaderRegions,
  locateStoredMemberRegions,
  locateStoredMembers,
  toBlockMapOptions,
} from "../../differentialUpdateInfoBuilder.js"
import { getWindowsInstallationAppPackageName, getWindowsInstallationDirName } from "../../targetUtil.js"
import { Commands } from "./Commands.js"
import { Defines } from "./Defines.js"
import { addCustomMessageFileInclude, createAddLangsMacro, LangConfigurator } from "./nsisLang.js"
import { computeLicensePage } from "./nsisLicense.js"
import { NsisOptions, PortableOptions } from "./nsisOptions.js"
import { NsisScriptGenerator, nsisEscapeString, nsisQuotePath } from "./nsisScriptGenerator.js"
import { ELECTRON_BUILDER_NS_UUID, ProgIdMaker } from "./progId.js"
import { assertInstallerDebugLoggingSupported, getMakeNsisPath, getNsisPluginsPath, NsisToolsetOptions } from "../../../toolsets/nsis.js"
import { AppPackageHelper, CopyElevateHelper, nsisTemplatesDir, UninstallerReader } from "./nsisUtil.js"
import { checkMakensisOutput, verifyInstallerSize } from "./nsisValidation.js"
import _fsExtra from "fs-extra"
const { readFile, stat, unlink } = _fsExtra

const debug = _debug("electron-builder:nsis")

// How long makensis may run before the build fails. It compresses the app archive again for a portable executable, which is CPU-bound:
// on a build machine busy with other builds (CI runners building several installers at once) that took over the 4 minutes other piped
// commands get.
const MAKENSIS_TIMEOUT_MS = 15 * 60 * 1000

/** The member `differentialPackage: "store-asar"` keeps uncompressed in the app package, relative to the unpacked app dir. */
export const STORED_ASAR_PATH = "resources/app.asar"

/**
 * The `archive()` options `buildAppPackage` packages the unpacked app with, before the differential-aware
 * adjustments of `configureDifferentialAwareArchiveOptions`. Exported so the benchmark
 * (`test/src/differentialOneLineBenchTest.ts`) packages exactly like a real build instead of copying these.
 */
export function createAppPackageArchiveOptions(compression: ArchiveOptions["compression"], excluded: Array<string> | null, storedPaths: Array<string> | null): ArchiveOptions {
  return {
    withoutDir: true,
    compression,
    // The install-time Nsis7z extractor only decodes plain LZMA2/Copy and single-stream BCJ — not
    // the CPU branch converters modern 7za applies to executables (BCJ2 on x86/x64, ARM64 on
    // arm64), which it silently skips, dropping the main exe and every native binary from the
    // install. Pin the payload to a filter it can decode. See #9983.
    installTimeDecodable: true,
    excluded,
    storedPaths,
  }
}

const USE_NSIS_BUILT_IN_COMPRESSOR = false

/**
 * Whether a packed app can use the copy of the installer that the NSIS installer keeps in the updater cache
 * (`APP_INSTALLER_STORE_FILE`). Only electron-updater reads it, as the base for a differential download, and
 * electron-updater finds that cache through the `app-update.yml` written into the app's resources when
 * publishing is configured. Without that file nothing reads the copy, so the installer does not write it
 * (and the uninstaller does not leave it behind, #9505).
 */
export async function hasUpdaterConfig(packager: Pick<WinPackager, "getResourcesDir">, archs: Map<Arch, string>): Promise<boolean> {
  const found = await Promise.all(Array.from(archs.values(), appOutDir => statOrNull(path.join(packager.getResourcesDir(appOutDir), "app-update.yml"))))
  return found.some(it => it != null)
}

export class NsisTarget extends Target {
  readonly options: NsisOptions

  /** @private */
  readonly archs: Map<Arch, string> = new Map()
  readonly isAsyncSupported = false

  constructor(
    readonly packager: WinPackager,
    readonly outDir: string,
    targetName: string,
    protected readonly packageHelper: AppPackageHelper
  ) {
    super(targetName)

    this.packageHelper.refCount++

    // nsisWeb is merged into a copy of the nsis options, so it does not change `nsis.publish` for the nsis target
    this.options =
      targetName === "portable"
        ? Object.create(null)
        : {
            preCompressedFileExtensions: [".avi", ".mov", ".m4v", ".mp4", ".m4p", ".qt", ".mkv", ".webm", ".vmdk"],
            ...clonePlainObjects(this.packager.config.nsis),
          }

    if (targetName !== "nsis") {
      deepAssign(this.options, (this.packager.config as any)[targetName === "nsis-web" ? "nsisWeb" : targetName])
    }

    // Fails before packaging rather than when makensis rejects LogSet. Portable has no such option (its template never logs).
    if (this.options.installerDebugLogging === true) {
      assertInstallerDebugLoggingSupported(this.packager.config.toolsets?.nsis, this.name)
    }

    const deps = packager.metadata.dependencies
    if (deps != null && deps["electron-squirrel-startup"] != null) {
      log.warn('"electron-squirrel-startup" dependency is not required for NSIS')
    }

    if (this.options.useZip === true && !this.isZipPayload) {
      if (this.isWebInstaller) {
        log.warn({ target: this.name, solution: "useZip only applies to the nsis and portable targets" }, "useZip is ignored because the web installer always uses a 7z package")
      } else {
        log.warn(
          { target: this.name, solution: "set differentialPackage: false to get a zip payload" },
          "useZip is ignored because differential-aware builds always use a 7z payload"
        )
      }
    }
  }

  get shouldBuildUniversalInstaller() {
    const buildSeparateInstallers = this.options.buildUniversalInstaller === false
    return !buildSeparateInstallers
  }

  build(appOutDir: string, arch: Arch) {
    this.archs.set(arch, appOutDir)
    if (!this.shouldBuildUniversalInstaller) {
      return this.buildInstaller(new Map<Arch, string>().set(arch, appOutDir))
    }
    return Promise.resolve()
  }

  get isBuildDifferentialAware(): boolean {
    return !this.isPortable && this.options.differentialPackage !== false
  }

  // Single source of truth for the payload format: the archive written in buildAppPackage and the
  // extractor selected by the ZIP_COMPRESSION / COMPRESSION_METHOD defines must never disagree.
  // The web installer's download/extract path only handles 7z, so it never gets a zip package.
  private get isZipPayload(): boolean {
    return !this.isWebInstaller && !this.isBuildDifferentialAware && this.options.useZip === true
  }

  private get isStoreAsar(): boolean {
    return this.isBuildDifferentialAware && this.options.differentialPackage === "store-asar"
  }

  /**
   * Everything that makes buildAppPackage's archive differ between targets. Targets sharing an
   * AppPackageHelper (nsis + portable) reuse one app package per arch only when this key matches,
   * so a target never embeds an archive whose format or layout was chosen by another target.
   * @private
   */
  get appPackageCacheKey(): string {
    const options = this.options
    return JSON.stringify({
      format: this.isZipPayload ? "zip" : "7z",
      differentialAware: this.isBuildDifferentialAware,
      storeAsar: this.isStoreAsar,
      excluded: this.getPreCompressedFileExtensions(),
      // mirrors CopyElevateHelper's per-target packElevateHelper / perMachine resolution
      elevate: options.packElevateHelper !== false || options.perMachine === true,
      blockmap: this.isBuildDifferentialAware && this.isWebInstaller,
    })
  }

  private getPreCompressedFileExtensions(): Array<string> | null {
    const result = this.isWebInstaller ? null : this.options.preCompressedFileExtensions
    return result == null ? null : asArray(result).map(it => (it.startsWith(".") ? it : `.${it}`))
  }

  /**
   * @private
   * @returns the package file info plus the absolute source paths of the members stored verbatim in it
   *   (`storedMemberFiles`, empty unless `differentialPackage` is `"store-asar"`).
   */
  async buildAppPackage(
    appOutDir: string,
    arch: Arch,
    elevateHelper?: CopyElevateHelper | null,
    fileNameSuffix = ""
  ): Promise<{ fileInfo: PackageFileInfo; storedMemberFiles: Array<string> }> {
    const packager = this.packager

    const isBuildDifferentialAware = this.isBuildDifferentialAware
    // the stored 7z header and its finer chunking only with binary block maps, so a JSON-format build stays as before
    const isBinaryBlockMap = isBuildDifferentialAware && getBlockMapFormat(packager) === BINARY_BLOCK_MAP_FORMAT
    const format = this.isZipPayload ? "zip" : "7z"
    const archiveFile = path.join(this.outDir, `${packager.appInfo.sanitizedName}-${packager.appInfo.version}-${Arch[arch]}${fileNameSuffix}.nsis.${format}`)
    const preCompressedFileExtensions = this.getPreCompressedFileExtensions()
    const isStoreAsar = this.isStoreAsar
    if (isStoreAsar) {
      await this.warnIfStoreAsarHasNoAsar(appOutDir)
    }
    // Opt-in via differentialPackage: "store-asar" — keep the asar a byte-stable Copy member so a
    // differential update pays only for its changed blocks instead of re-downloading the whole
    // recompressed asar (see nsisOptions docs). The blockmap chunks these verbatim bytes finer.
    const storedPaths = isStoreAsar ? [STORED_ASAR_PATH] : null
    // archive() skips a stored path that does not exist (e.g. `asar: false`, warned about above), so
    // only the members that really end up in the package are located in it for the block map.
    const storedMemberFiles: Array<string> = []
    for (const storedPath of storedPaths ?? []) {
      const memberFile = path.join(appOutDir, storedPath)
      if (await exists(memberFile)) {
        storedMemberFiles.push(memberFile)
      }
    }
    const archiveOptions = createAppPackageArchiveOptions(
      packager.compression,
      preCompressedFileExtensions == null ? null : preCompressedFileExtensions.map(it => `*${it}`),
      storedPaths
    )
    // 7za stores what a symlink points to: one that leaves the app fails the package unless fileOptions.allowExternalLinks allows it
    archiveOptions.externalLinks = await packager.getExternalLinkPolicy()

    const timer = time(`nsis package, ${Arch[arch]}`)
    await archive(format, archiveFile, appOutDir, isBuildDifferentialAware ? configureDifferentialAwareArchiveOptions(archiveOptions, isBinaryBlockMap) : archiveOptions)
    timer.end()

    // Inject elevate.exe into the archive via a temp staging dir, never by mutating appOutDir
    // during packaging. The copy into win-unpacked is deferred until all targets finish, so
    // concurrent targets (Squirrel, ZIP, etc.) never pick up elevate.exe non-deterministically.
    // `archiveOptions` was mutated in place by configureDifferentialAwareArchiveOptions above
    // (when differential-aware), so it already reflects the effective compression settings.
    if (elevateHelper) {
      await elevateHelper.addToArchive(archiveFile, this, format, archiveOptions, appOutDir)
    }

    if (isBuildDifferentialAware && this.isWebInstaller) {
      const regions = [
        ...(await locateStoredMemberRegions(archiveFile, storedMemberFiles)),
        ...(isBinaryBlockMap ? await locateArchiveHeaderRegions(archiveFile, [archiveFile]) : []),
      ]
      const data = await appendBlockmap(archiveFile, toBlockMapOptions(regions))
      return {
        fileInfo: {
          ...data,
          path: archiveFile,
        },
        storedMemberFiles,
      }
    } else {
      return { fileInfo: await createPackageFileInfo(archiveFile), storedMemberFiles }
    }
  }

  /**
   * `archive()` silently skips stored paths that don't exist, so without an asar (e.g. `asar: false`)
   * "store-asar" would do nothing unnoticed. The fallback is harmless — the differential package is
   * non-solid, so each unpacked file is already its own block — but say so once per target.
   * @private
   */
  async warnIfStoreAsarHasNoAsar(appOutDir: string): Promise<void> {
    // every arch is packaged with the same asar setting, so checking the first one is enough (and
    // flagging before the await keeps concurrent per-arch packaging from warning twice)
    if (this.storeAsarChecked) {
      return
    }
    this.storeAsarChecked = true
    const asarFile = path.join(appOutDir, STORED_ASAR_PATH)
    if (await exists(asarFile)) {
      return
    }
    log.warn(
      { reason: `${STORED_ASAR_PATH} not found (e.g. asar is disabled)`, file: log.filePath(asarFile) },
      'differentialPackage "store-asar" has no effect, the app package is compressed normally'
    )
  }

  private storeAsarChecked = false

  protected installerFilenamePattern(primaryArch?: Arch | null, defaultArch?: string): string {
    const setupText = this.isPortable ? "" : "Setup "
    const archSuffix = !this.shouldBuildUniversalInstaller && primaryArch != null ? getArchSuffix(primaryArch, defaultArch) : ""

    return "${productName} " + setupText + "${version}" + archSuffix + ".${ext}"
  }

  get writesUpdateInfo(): boolean {
    return !this.isPortable
  }

  private get isPortable(): boolean {
    return this.name === "portable"
  }

  async finishBuild(): Promise<any> {
    if (!this.shouldBuildUniversalInstaller) {
      await super.finishBuild()
      return this.packageHelper.finishBuild()
    }
    try {
      const { pattern } = this.packager.artifactPatternConfig(this.options, this.installerFilenamePattern())
      const builds = new Set([this.archs])
      if (pattern.includes("${arch}") && this.archs.size > 1) {
        ;[...this.archs].forEach(([arch, appOutDir]) => builds.add(new Map().set(arch, appOutDir)))
      }
      const doBuildArchs = builds.values()
      for (const archs of doBuildArchs) {
        await this.buildInstaller(archs)
      }
    } finally {
      await super.finishBuild()
      await this.packageHelper.finishBuild()
    }
  }

  get appGuid(): string {
    return this.options.guid || UUID.v5(this.packager.appInfo.id, ELECTRON_BUILDER_NS_UUID)
  }

  private async buildInstaller(archs: Map<Arch, string>): Promise<any> {
    const primaryArch: Arch | null = archs.size === 1 ? (archs.keys().next().value ?? null) : null
    const packager = this.packager
    const appInfo = packager.appInfo
    const options = this.options
    const defaultArch = chooseNotNull(this.packager.platformOptions.defaultArch, this.packager.config.defaultArch) ?? undefined
    const installerFilename = packager.expandArtifactNamePattern(options, "exe", primaryArch, this.installerFilenamePattern(primaryArch, defaultArch), false, defaultArch)
    const oneClick = options.oneClick !== false
    const installerPath = path.join(this.outDir, installerFilename)

    const logFields: any = {
      target: this.name,
      file: log.filePath(installerPath),
      archs: Array.from(archs.keys())
        .map(it => Arch[it])
        .join(", "),
    }
    const isPerMachine = options.perMachine === true

    if (!this.isPortable) {
      logFields.oneClick = oneClick
      logFields.perMachine = isPerMachine
    }

    await packager.emitArtifactBuildStarted(
      {
        targetPresentableName: this.name,
        file: installerPath,
        arch: primaryArch,
      },
      logFields
    )

    // multiUser.nsh: on Windows on ARM, the per-machine mode (INSTALL_MODE_PER_ALL_USERS_REQUIRED) installs the arm64 app into Program Files,
    // not Program Files (x86), since v27. With the x64 app in the installer, the folder was Program Files there already.
    if ((!oneClick || isPerMachine) && archs.has(Arch.arm64) && !archs.has(Arch.x64)) {
      log
        .once("nsis-arm64-per-machine-folder")
        .warn(
          { target: this.name, solution: "pass /D=<folder> to the installer to install elsewhere" },
          "Since electron-builder v27, an NSIS installer for arm64 without x64 puts a new per-machine installation into Program Files on Windows on ARM instead of Program Files (x86); " +
            "an existing installation keeps its folder. See https://www.electron.build/docs/migration/v27-build-changes#nsis-arm64-per-machine-program-files"
        )
    }
    await this.warnAboutRunningAppCheckChange()

    // installer.nsi: a silent install in the per-machine mode without an installation to update asks for elevation since v27
    if (!oneClick && !isPerMachine && options.selectPerMachineByDefault === true) {
      log
        .once("nsis-silent-per-machine-install-elevates")
        .warn(
          { target: this.name, solution: "run a silent install with administrator rights, or pass /currentuser to it to install per-user" },
          "Since electron-builder v27, a silent install (/S) of an assisted NSIS installer with selectPerMachineByDefault that is not run with administrator rights and finds no installation " +
            "asks for elevation instead of installing per-machine without it: Windows shows a UAC prompt, and the installer exits with code 1223 when the prompt is declined " +
            "(with allowElevation false it exits with code 740 without a prompt). " +
            "See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-silent-per-machine-install-elevates"
        )
    }

    const uninstallAppKey = this.appGuid.replace(/\\/g, " - ")
    const defines: Defines = {
      APP_ID: appInfo.id,
      APP_GUID: this.appGuid,
      // Windows bug - entry in Software\Microsoft\Windows\CurrentVersion\Uninstall cannot have \ symbols (dir)
      UNINSTALL_APP_KEY: uninstallAppKey,
      PRODUCT_NAME: appInfo.productName,
      PRODUCT_FILENAME: appInfo.productFilename,
      APP_FILENAME: getWindowsInstallationDirName(appInfo, !oneClick || isPerMachine),
      APP_DESCRIPTION: appInfo.description,
      VERSION: appInfo.version,

      PROJECT_DIR: packager.projectDir,
      BUILD_RESOURCES_DIR: packager.buildResourcesDir,

      APP_PACKAGE_NAME: getWindowsInstallationAppPackageName(appInfo.name),
    }
    if (options.installerDebugLogging === true) {
      defines.ENABLE_LOGGING_ELECTRON_BUILDER = null
    }
    if (uninstallAppKey !== this.appGuid) {
      defines.UNINSTALL_REGISTRY_KEY_2 = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${this.appGuid}`
    }

    const { homepage } = this.packager.metadata
    use(options.uninstallUrlHelp || homepage, it => (defines.UNINSTALL_URL_HELP = it))
    use(options.uninstallUrlInfoAbout || homepage, it => (defines.UNINSTALL_URL_INFO_ABOUT = it))
    use(options.uninstallUrlUpdateInfo || homepage, it => (defines.UNINSTALL_URL_UPDATE_INFO = it))
    use(options.uninstallUrlReadme || homepage, it => (defines.UNINSTALL_URL_README = it))

    const commands: Commands = {
      OutFile: nsisQuotePath(installerPath),
      VIProductVersion: appInfo.getVersionInWeirdWindowsForm(),
      VIAddVersionKey: this.computeVersionKey(),
      Unicode: this.isUnicodeEnabled,
    }

    const isPortable = this.isPortable
    const iconPath = (isPortable ? null : await packager.getResource(options.installerIcon, "installerIcon.ico")) || (await packager.getIconPath())
    if (iconPath != null) {
      if (isPortable) {
        commands.Icon = nsisQuotePath(iconPath)
      } else {
        defines.MUI_ICON = iconPath
        defines.MUI_UNICON = iconPath
      }
    }

    const { packageFiles, estimatedSize, storedMemberFiles } = await this.resolveArchPackageFiles(archs, defines, packager)

    this.configureDefinesForAllTypeOfInstaller(defines)
    // the web installer has no copy of itself to keep, and the portable template never writes one
    if (!this.isWebInstaller && !isPortable) {
      if (await hasUpdaterConfig(packager, archs)) {
        defines.KEEP_INSTALLER_FOR_UPDATER = null
      } else {
        // logged once per target, not once per installer (per-arch installers share the packed apps' publish setup)
        log
          .once("nsis-updater-config-missing", this)
          .info(
            { reason: "resources/app-update.yml not found (no publish configuration)" },
            "installer copy for electron-updater's differential download cache is skipped, so an app that sets updateConfigPath elsewhere will download updates in full"
          )
      }
    }
    if (isPortable) {
      const { unpackDirName, requestExecutionLevel, splashImage } = options as PortableOptions
      defines.REQUEST_EXECUTION_LEVEL = requestExecutionLevel || "user"

      // https://github.com/electron-userland/electron-builder/issues/5764
      if (typeof unpackDirName === "string" || !unpackDirName) {
        defines.UNPACK_DIR_NAME = unpackDirName || generateKsuid()
      }

      if (splashImage != null) {
        defines.SPLASH_IMAGE = path.resolve(packager.projectDir, splashImage)
      }
    } else {
      await this.configureDefines(oneClick, defines)
    }

    if (estimatedSize !== 0) {
      // in kb
      defines.ESTIMATED_SIZE = Math.round(estimatedSize / 1024)
    }

    if (packager.compression === "store") {
      commands.SetCompress = "off"
    } else {
      // difference - 33.540 vs 33.601, only 61 KB (but zip is faster to decompress)
      // do not use /SOLID - "With solid compression, files are uncompressed to temporary file before they are copied to their final destination",
      // it is not good for portable installer (where built-in NSIS compression is used). http://forums.winamp.com/showpost.php?p=2982902&postcount=6
      commands.SetCompressor = "zlib"
      if (!this.isWebInstaller) {
        defines.COMPRESS = "auto"
      }
    }

    debug(defines)
    debug(commands)

    if (packager.packagerOptions.effectiveOptionComputed != null && (await packager.packagerOptions.effectiveOptionComputed([defines, commands]))) {
      return
    }

    // prepare short-version variants of defines and commands, to make an uninstaller that doesn't differ much from the previous one
    const definesUninstaller = { ...defines }
    const commandsUninstaller = { ...commands }
    if (appInfo.shortVersion != null) {
      definesUninstaller.VERSION = appInfo.shortVersion
      commandsUninstaller.VIProductVersion = appInfo.shortVersionWindows
      commandsUninstaller.VIAddVersionKey = this.computeVersionKey(true)
    }

    this.buildQueueManager.add(async () => {
      const sharedHeader = await this.computeCommonInstallerScriptHeader()
      let rawScript: string
      let isCustomScript = false
      if (isPortable) {
        rawScript = await readFile(path.join(nsisTemplatesDir, "portable.nsi"), "utf8")
      } else {
        const result = await this.computeScriptAndSignUninstaller(definesUninstaller, commandsUninstaller, installerPath, sharedHeader, archs)
        rawScript = result.script
        isCustomScript = result.isCustomScript
      }

      // copy outfile name into main options, as the computeScriptAndSignUninstaller function was kind enough to add important data to temporary defines.
      defines.UNINSTALLER_OUT_FILE = definesUninstaller.UNINSTALLER_OUT_FILE

      // Skip size verification for portable (NSIS recompresses the archive, installer < archive is normal)
      // and for custom scripts (may not embed archives).
      await this.executeMakensis(defines, commands, sharedHeader + (await this.computeFinalScript(rawScript, true, archs)), { skipSizeVerification: isPortable || isCustomScript })
      const [signResult] = await Promise.all([packager.signIf(installerPath), defines.UNINSTALLER_OUT_FILE == null ? Promise.resolve() : unlink(defines.UNINSTALLER_OUT_FILE)])
      // electron-updater verifies the Authenticode signature of this installer (the nsis installer / the nsis-web stub)
      // against the publisherName in app-update.yml; the portable executable is never installed as an update
      if (!isPortable) {
        await verifyUpdateInstallerPublisher(packager, installerPath, signResult, archs.values())
      }

      const safeArtifactName = computeSafeArtifactNameIfNeeded(installerFilename, () => this.generateGitHubInstallerName(primaryArch, defaultArch))
      let updateInfo: any
      if (this.isWebInstaller) {
        updateInfo = createNsisWebDifferentialUpdateInfo(installerPath, packageFiles)
      } else if (this.isBuildDifferentialAware) {
        // Every arch package is embedded verbatim in the installer (SetCompress off), so the stored
        // members and the archive headers of all of them sit verbatim in the signed installer too;
        // locate them there. The v3 map is additionally cut at every packed file of a stored asar.
        const members = await locateStoredMembers(installerPath, storedMemberFiles)
        const archiveFiles = Object.values(packageFiles).map(it => it.path)
        const blockMapOptions = await installerBlockMapOptions(installerPath, members, archiveFiles, getBlockMapFormat(packager))
        updateInfo = await createBlockmap(installerPath, this, packager, safeArtifactName, primaryArch, blockMapOptions)
      }

      // a per-machine build always packs elevate.exe (see CopyElevateHelper), unless the framework has no elevate helper
      if (isPerMachine && packager.framework.isCopyElevateHelper) {
        // without a blockmap (`differentialPackage: false`), the update info of the installer is only its checksum
        updateInfo ??= { sha512: await hashFile(installerPath) }
        updateInfo.isAdminRightsRequired = true
      }

      await packager.emitArtifactBuildCompleted({
        file: installerPath,
        updateInfo,
        target: this,
        packager,
        arch: primaryArch,
        safeArtifactName,
        isWriteUpdateInfo: !this.isPortable,
      })
    })
  }

  private async resolveArchPackageFiles(
    archs: Map<Arch, string>,
    defines: Defines,
    packager: WinPackager
  ): Promise<{ packageFiles: { [arch: string]: PackageFileInfo }; estimatedSize: number; storedMemberFiles: Array<string> }> {
    const packageFiles: { [arch: string]: PackageFileInfo } = {}
    // stored (Copy) members of every arch package, to be located in the installer for its block map
    const storedMemberFiles: Array<string> = []
    let estimatedSize = 0
    const options = this.options

    if (this.isPortable && options.useZip) {
      for (const [arch, dir] of archs.entries()) {
        defines[arch === Arch.x64 ? "APP_DIR_64" : arch === Arch.arm64 ? "APP_DIR_ARM64" : "APP_DIR_32"] = dir
      }
    } else if (USE_NSIS_BUILT_IN_COMPRESSOR && archs.size === 1) {
      const value: Arch | undefined = archs.keys().next().value
      use(value, v => (defines.APP_BUILD_DIR = archs.get(v)))
    } else {
      await Promise.all(
        Array.from(archs.keys()).map(async arch => {
          const { fileInfo, unpackedSize, storedMemberFiles: archStoredMemberFiles } = await this.packageHelper.packArch(arch, this)
          storedMemberFiles.push(...archStoredMemberFiles)
          const file = fileInfo.path
          const defineKey = arch === Arch.x64 ? "APP_64" : arch === Arch.arm64 ? "APP_ARM64" : "APP_32"
          defines[defineKey] = file
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          const defineNameKey = `${defineKey}_NAME` as "APP_64_NAME" | "APP_ARM64_NAME" | "APP_32_NAME"
          defines[defineNameKey] = path.basename(file)
          // nsis expect a hexadecimal string
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          const defineHashKey = `${defineKey}_HASH` as "APP_64_HASH" | "APP_ARM64_HASH" | "APP_32_HASH"
          defines[defineHashKey] = Buffer.from(fileInfo.sha512, "base64").toString("hex").toUpperCase()
          // NSIS accepts size in KiloBytes and supports only whole numbers
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          const defineUnpackedSizeKey = `${defineKey}_UNPACKED_SIZE` as "APP_64_UNPACKED_SIZE" | "APP_ARM64_UNPACKED_SIZE" | "APP_32_UNPACKED_SIZE"
          defines[defineUnpackedSizeKey] = Math.ceil(unpackedSize / 1024).toString()

          if (this.isWebInstaller) {
            await packager.emitArtifactBuildCompleted({ file, target: this, arch, packager })
            packageFiles[Arch[arch]] = fileInfo
          }
          estimatedSize += unpackedSize
        })
      )
    }

    return { packageFiles, estimatedSize, storedMemberFiles }
  }

  protected generateGitHubInstallerName(primaryArch: Arch | null, defaultArch: string | undefined): string {
    const appInfo = this.packager.appInfo
    const classifier = appInfo.name.toLowerCase() === appInfo.name ? "setup-" : "Setup-"
    const archSuffix = !this.shouldBuildUniversalInstaller && primaryArch != null ? getArchSuffix(primaryArch, defaultArch) : ""
    return `${appInfo.name}-${this.isPortable ? "" : classifier}${appInfo.version}${archSuffix}.exe`
  }

  private get isUnicodeEnabled(): boolean {
    return this.options.unicode !== false
  }

  /** Selects the log-enabled NSIS bundle (nsis@2.0.4 and newer publish one) when `installerDebugLogging` is on. */
  get nsisToolsetOptions(): NsisToolsetOptions {
    return { debugLogging: this.options.installerDebugLogging === true }
  }

  get isWebInstaller(): boolean {
    return false
  }

  private async computeScriptAndSignUninstaller(
    defines: Defines,
    commands: Commands,
    installerPath: string,
    sharedHeader: string,
    archs: Map<Arch, string>
  ): Promise<{ script: string; isCustomScript: boolean }> {
    const packager = this.packager
    const customScriptPath = await packager.getResource(this.options.script, "installer.nsi")
    const script = await readFile(customScriptPath || path.join(nsisTemplatesDir, "installer.nsi"), "utf8")

    if (customScriptPath != null) {
      // a custom script writes its own uninstaller at install time: honored under forceCodeSigning, but not silently
      if (packager.forceCodeSigning) {
        log.warn({ reason: "custom NSIS script is used" }, "uninstaller is not signed by electron-builder, although forceCodeSigning is enabled")
      } else {
        log.info({ reason: "custom NSIS script is used" }, "uninstaller is not signed by electron-builder")
      }
      return { script, isCustomScript: true }
    }

    // https://github.com/electron-userland/electron-builder/issues/2103
    // it is more safe and reliable to write uninstaller to our out dir
    // to support parallel builds, the uninstaller path must be unique to each target and arch combination
    const uninstallerPath = path.join(this.outDir, `${path.basename(installerPath, "exe")}__uninstaller.exe`)
    const isWin = process.platform === "win32"
    defines.BUILD_UNINSTALLER = null
    defines.UNINSTALLER_OUT_FILE = isWin ? uninstallerPath : path.win32.join("Z:", uninstallerPath)
    await this.executeMakensis(defines, commands, sharedHeader + (await this.computeFinalScript(script, false, archs)))

    // The uninstaller is extracted from the installer in JS, emulating what NSIS `WriteUninstaller` does, and verified with the NSIS CRC check.
    // Running the installer (natively, via wine or in a VM) is only a fallback, e.g. for solid compression or `!uninstfinalize`.
    try {
      await UninstallerReader.exec(installerPath, uninstallerPath)
    } catch (error: any) {
      log.warn({ reason: error.message }, "cannot extract uninstaller from installer, running installer to write it instead")
      await this.runInstallerToWriteUninstaller(installerPath, uninstallerPath)
    }
    await packager.signIf(uninstallerPath)

    delete defines.BUILD_UNINSTALLER
    // platform-specific path, not wine
    defines.UNINSTALLER_OUT_FILE = uninstallerPath
    return { script, isCustomScript: false }
  }

  private async runInstallerToWriteUninstaller(installerPath: string, uninstallerPath: string): Promise<void> {
    const vm = await this.packager.execVm.value
    // explicit timeout (2 minutes, as WineVmManager defaults to), so a stuck installer fails the build instead of hanging it on any host
    await vm.exec(installerPath, [], { env: { __COMPAT_LAYER: "RunAsInvoker" }, timeout: 120 * 1000 })
    // Parallels VM can exit after command execution, but NSIS continue to be running
    let i = 0
    while (!(await exists(uninstallerPath)) && i++ < 100) {
      // noinspection JSUnusedLocalSymbols
      await sleep(300)
    }
  }

  private computeVersionKey(short = false) {
    // Error: invalid VIProductVersion format, should be X.X.X.X
    // so, we must strip beta
    const localeId = this.options.language || "1033"
    const appInfo = this.packager.appInfo
    const versionKey = [
      `/LANG=${localeId} ProductName "${nsisEscapeString(appInfo.productName)}"`,
      `/LANG=${localeId} ProductVersion "${nsisEscapeString(appInfo.version)}"`,
      `/LANG=${localeId} LegalCopyright "${nsisEscapeString(appInfo.copyright)}"`,
      `/LANG=${localeId} FileDescription "${nsisEscapeString(appInfo.description)}"`,
      `/LANG=${localeId} FileVersion "${nsisEscapeString(appInfo.buildVersion)}"`,
    ]
    if (short) {
      versionKey[1] = `/LANG=${localeId} ProductVersion "${nsisEscapeString(appInfo.shortVersion!)}"`
      versionKey[4] = `/LANG=${localeId} FileVersion "${nsisEscapeString(appInfo.shortVersion!)}"`
    }
    use(this.packager.platformOptions.legalTrademarks, it => versionKey.push(`/LANG=${localeId} LegalTrademarks "${nsisEscapeString(it)}"`))
    use(appInfo.companyName, it => versionKey.push(`/LANG=${localeId} CompanyName "${nsisEscapeString(it)}"`))
    return versionKey
  }

  protected configureDefines(oneClick: boolean, defines: Defines): Promise<any> {
    const packager = this.packager
    const options = this.options

    const asyncTaskManager = new AsyncTaskManager(packager.cancellationToken)

    if (oneClick) {
      defines.ONE_CLICK = null
      if (options.runAfterFinish !== false) {
        defines.RUN_AFTER_FINISH = null
      }
      asyncTaskManager.add(() => this.loadInstallerHeaderIcon(defines))
    } else {
      if (options.runAfterFinish === false) {
        defines.HIDE_RUN_AFTER_FINISH = null
      }
      asyncTaskManager.add(() => this.loadInstallerHeader(defines))
      asyncTaskManager.add(() => this.loadInstallerSidebar(defines))
      if (options.allowElevation !== false) {
        defines.MULTIUSER_INSTALLMODE_ALLOW_ELEVATION = null
      }
    }

    if (options.perMachine === true) {
      defines.INSTALL_MODE_PER_ALL_USERS = null
    }

    if (options.selectPerMachineByDefault === true) {
      defines.INSTALL_MODE_PER_ALL_USERS_DEFAULT = null
    }

    if (!oneClick || options.perMachine === true) {
      defines.INSTALL_MODE_PER_ALL_USERS_REQUIRED = null
    }

    if (options.allowUnelevatedPerMachineUpdate === true) {
      // only the assisted installer's per-user mode elevates for an update of a per-machine installation: a one-click installer is either
      // per-user or (with perMachine) always elevated, and a perMachine installer is always elevated
      if (oneClick || options.perMachine === true) {
        throw new InvalidConfigurationError(
          "allowUnelevatedPerMachineUpdate makes sense only for assisted installer without perMachine (please set oneClick and perMachine to false)"
        )
      }
      defines.ALLOW_UNELEVATED_PER_MACHINE_UPDATE = null
    }

    if (options.allowToChangeInstallationDirectory) {
      if (oneClick) {
        throw new InvalidConfigurationError("allowToChangeInstallationDirectory makes sense only for assisted installer (please set oneClick to false)")
      }
      defines.allowToChangeInstallationDirectory = null
    }

    if (options.removeDefaultUninstallWelcomePage) {
      defines.removeDefaultUninstallWelcomePage = null
    }

    const commonOptions = getEffectiveOptions(options, packager)

    if (commonOptions.menuCategory != null) {
      defines.MENU_FILENAME = commonOptions.menuCategory
    }

    defines.SHORTCUT_NAME = commonOptions.shortcutName

    if (options.deleteAppDataOnUninstall) {
      defines.DELETE_APP_DATA_ON_UNINSTALL = null
    }

    asyncTaskManager.add(() => this.loadUninstallerIcon(defines))

    defines.UNINSTALL_DISPLAY_NAME = packager.expandMacro(options.uninstallDisplayName || "${productName} ${version}", null, {}, false)
    if (commonOptions.isCreateDesktopShortcut === DesktopShortcutCreationPolicy.NEVER) {
      defines.DO_NOT_CREATE_DESKTOP_SHORTCUT = null
    }
    if (commonOptions.isCreateDesktopShortcut === DesktopShortcutCreationPolicy.ALWAYS) {
      defines.RECREATE_DESKTOP_SHORTCUT = null
    }
    if (!commonOptions.isCreateStartMenuShortcut) {
      defines.DO_NOT_CREATE_START_MENU_SHORTCUT = null
    }

    if (options.displayLanguageSelector === true) {
      defines.DISPLAY_LANG_SELECTOR = null
    }

    return asyncTaskManager.awaitTasks()
  }

  private async loadInstallerHeaderIcon(defines: Defines): Promise<void> {
    const icon = await this.packager.getResource(this.options.installerHeaderIcon, "installerHeaderIcon.ico")
    if (icon != null) {
      defines.HEADER_ICO = icon
    }
  }

  private async loadInstallerHeader(defines: Defines): Promise<void> {
    const header = await this.packager.getResource(this.options.installerHeader, "installerHeader.bmp")
    if (header != null) {
      defines.MUI_HEADERIMAGE = null
      defines.MUI_HEADERIMAGE_RIGHT = null
      defines.MUI_HEADERIMAGE_BITMAP = header
    }
  }

  private async loadInstallerSidebar(defines: Defines): Promise<void> {
    const bitmap = (await this.packager.getResource(this.options.installerSidebar, "installerSidebar.bmp")) || "${NSISDIR}\\Contrib\\Graphics\\Wizard\\nsis3-metro.bmp"
    defines.MUI_WELCOMEFINISHPAGE_BITMAP = bitmap
    defines.MUI_UNWELCOMEFINISHPAGE_BITMAP = (await this.packager.getResource(this.options.uninstallerSidebar, "uninstallerSidebar.bmp")) || bitmap
  }

  private async loadUninstallerIcon(defines: Defines): Promise<void> {
    const icon = await this.packager.getResource(this.options.uninstallerIcon, "uninstallerIcon.ico")
    if (icon != null) {
      // we don't need to copy MUI_UNICON (defaults to app icon), so, we have 2 defines
      defines.UNINSTALLER_ICON = icon
      defines.MUI_UNICON = icon
    }
  }

  private configureDefinesForAllTypeOfInstaller(defines: Defines): void {
    const appInfo = this.packager.appInfo
    const companyName = appInfo.companyName
    if (companyName != null) {
      defines.COMPANY_NAME = companyName
    }

    // electron uses product file name as app data, define it as well to remove on uninstall
    if (defines.APP_FILENAME !== appInfo.productFilename) {
      defines.APP_PRODUCT_FILENAME = appInfo.productFilename
    }

    if (this.isWebInstaller) {
      defines.APP_PACKAGE_STORE_FILE = `${appInfo.updaterCacheDirName}\\${CURRENT_APP_PACKAGE_FILE_NAME}`
    } else {
      defines.APP_INSTALLER_STORE_FILE = `${appInfo.updaterCacheDirName}\\${CURRENT_APP_INSTALLER_FILE_NAME}`
    }

    if (!this.isWebInstaller && defines.APP_BUILD_DIR == null) {
      if (this.isZipPayload) {
        defines.ZIP_COMPRESSION = null
      }

      defines.COMPRESSION_METHOD = this.isZipPayload ? "zip" : "7z"
    }
  }

  private async executeMakensis(defines: Defines, commands: Commands, script: string, opts: { skipSizeVerification?: boolean } = {}): Promise<void> {
    const args: Array<string> = this.options.warningsAsErrors === false ? [] : ["-WX"]
    args.push("-INPUTCHARSET", "UTF8")
    for (const name of Object.keys(defines)) {
      const value: any = defines[name as keyof Defines]
      if (value == null) {
        args.push(`-D${name}`)
      } else {
        // nsisEscapeString prevents three classes of injection:
        //   1. Newlines  → replaced with spaces; a bare \n in a define value
        //      would terminate the current script line and let whatever follows
        //      be parsed as a new preprocessor directive (e.g. !system, !include).
        //   2. bare $ → escaped to $$; unescaped $ in a define value would cause
        //      NSIS to expand an unintended variable reference.  ${...} define
        //      references (e.g. ${NSISDIR}) and $(...) LangString references
        //      (e.g. $(customSN)) are left intact so they still expand correctly.
        //   3. " chars   → escaped to $\"; an unescaped " would break out of
        //      double-quoted NSIS string literals where ${DEFINE} is expanded.
        args.push(`-D${name}=${nsisEscapeString(String(value))}`)
      }
    }

    for (const name of Object.keys(commands)) {
      const value = commands[name as keyof Commands]
      if (Array.isArray(value)) {
        for (const c of value) {
          args.push(`-X${name} ${c}`)
        }
      } else {
        args.push(`-X${name} ${value}`)
      }
    }

    args.push("-")

    if (this.packager.debugLogger.isEnabled) {
      this.packager.debugLogger.add("nsis.script", script)
    }

    if (process.platform === "win32") {
      // fix for an issue caused by virus scanners, locking the file during write
      // https://github.com/electron-userland/electron-builder/issues/5005
      await ensureNotBusy(commands["OutFile"].replace(/"/g, ""))
    }

    const makensis = await getMakeNsisPath(this.packager.config.toolsets?.nsis, this.packager.buildResourcesDir, this.nsisToolsetOptions)
    const { stdout, stderr } = await spawnAndWriteWithOutput(
      makensis.path,
      args,
      script,
      {
        env: envWithoutPublishCredentials(makensis.env),
        cwd: nsisTemplatesDir,
      },
      MAKENSIS_TIMEOUT_MS
    )

    checkMakensisOutput(stdout, stderr)

    // Only verify output size for the final, non-web installer.
    // BUILD_UNINSTALLER: intermediate uninstaller build — no embedded archives.
    // APP_PACKAGE_STORE_FILE: nsis-web — archives downloaded at install-time.
    // skipSizeVerification: portable builds (NSIS recompresses the archive, so
    //   installer < archive_size is normal) and custom scripts (may not embed archives).
    if (!("BUILD_UNINSTALLER" in defines) && !("APP_PACKAGE_STORE_FILE" in defines) && !opts.skipSizeVerification) {
      const outFile = commands["OutFile"].replace(/^"|"$/g, "")
      await verifyInstallerSize(outFile, defines)
    }
  }

  private async computeCommonInstallerScriptHeader(): Promise<string> {
    const packager = this.packager
    const options = this.options
    const scriptGenerator = new NsisScriptGenerator()
    const langConfigurator = new LangConfigurator(options)

    scriptGenerator.include(path.join(nsisTemplatesDir, "include", "StdUtils.nsh"))

    const includeDir = path.join(nsisTemplatesDir, "include")
    scriptGenerator.addIncludeDir(includeDir)
    // allow custom scripts to `!include` sibling files from the build resources directory
    scriptGenerator.addIncludeDir(packager.buildResourcesDir)
    scriptGenerator.flags(["updated", "force-run", "keep-shortcuts", "no-desktop-shortcut", "delete-app-data", "allusers", "currentuser"])

    createAddLangsMacro(scriptGenerator, langConfigurator)

    const taskManager = new AsyncTaskManager(packager.cancellationToken)

    const bundledPluginArch = this.isUnicodeEnabled ? "x86-unicode" : "x86-ansi"
    taskManager.add(async () => {
      scriptGenerator.addPluginDir(
        bundledPluginArch,
        path.join(await getNsisPluginsPath(this.packager.config.toolsets?.nsis, this.packager.buildResourcesDir, this.nsisToolsetOptions), bundledPluginArch)
      )
    })

    for (const pluginArch of ["x86-unicode", "x86-ansi"]) {
      taskManager.add(async () => {
        const userPluginDir = path.join(packager.buildResourcesDir, pluginArch)
        const stat = await statOrNull(userPluginDir)
        if (stat != null && stat.isDirectory()) {
          scriptGenerator.addPluginDir(pluginArch, userPluginDir)
        }
      })
    }

    taskManager.addTask(addCustomMessageFileInclude("messages.yml", packager, scriptGenerator, langConfigurator))

    if (!this.isPortable && options.oneClick === false) {
      taskManager.addTask(addCustomMessageFileInclude("assistedMessages.yml", packager, scriptGenerator, langConfigurator))
    }

    taskManager.add(async () => {
      for (const customInclude of await this.resolveCustomIncludes()) {
        scriptGenerator.include(customInclude)
      }
    })

    await taskManager.awaitTasks()
    return scriptGenerator.build()
  }

  /**
   * Resolves the `include` option to a list of NSIS script paths.
   *
   * `include` may be a single path or an array of paths — each is resolved relative to the build resources directory first and then relative to the project directory.
   * When the option is not set, `build/installer.nsh` is auto-discovered — except for the portable target, which only ever includes explicitly configured scripts
   * (an auto-discovered `installer.nsh` is usually written for the installer target and must not silently leak into portable builds).
   */
  private async resolveCustomIncludes(): Promise<Array<string>> {
    const include = this.options.include
    if (Array.isArray(include)) {
      const result: Array<string> = []
      for (const entry of include) {
        const resolved = await this.packager.getResource(entry)
        if (resolved != null) {
          result.push(resolved)
        }
      }
      return result
    }

    if (this.isPortable && include == null) {
      return []
    }
    const resolved = this.isPortable ? await this.packager.getResource(include) : await this.packager.getResource(include, "installer.nsh")
    return resolved == null ? [] : [resolved]
  }

  /**
   * v27 registers each file association under a generated ProgID instead of the association name or
   * extension verbatim, so the old value could collide with an unrelated app. Nothing needs to change
   * in config — but a custom NSIS script that hard-codes the old ProgID to add shell verbs or extra
   * registry entries now writes them under a key nothing reads.
   *
   * Only warns when a custom script is actually supplied; the generated ProgID is invisible otherwise.
   */
  private async warnAboutProgIdFormatChange(fileAssociations: Array<FileAssociation>, progIdMaker: ProgIdMaker): Promise<void> {
    // checked first: resolving the custom script is not free, and computeFinalScript runs for every installer script
    const limited = log.once("nsis-progid-format-change", this)
    if (limited.isExhausted) {
      return
    }
    const packager = this.packager
    const hasCustomScript = (await this.resolveCustomIncludes()).length > 0 || (await packager.getResource(this.options.script, "installer.nsi")) != null
    if (!hasCustomScript) {
      return
    }
    const examples = fileAssociations
      .slice(0, 3)
      .map(item => {
        const ext = asArray(item.ext).map(normalizeExt)[0]
        return `${item.name || ext} -> ${progIdMaker.progId(item.name || ext)}`
      })
      .join(", ")
    limited.warn(
      { progIds: examples, solution: "update any registry keys, shell verbs, or external tooling that references the old ProgID" },
      "NSIS file associations now register a generated ProgID instead of the association name or extension. " +
        "You ship a custom NSIS script (nsis.include / nsis.script), which may reference the old value. " +
        "See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-file-association-progid-format-changed"
    )
  }

  /**
   * v27 changes the macros of the running-app check (allowOnlyOneInstallerInstance.nsh) that a custom script can insert: `KILL_PROCESS`
   * leaves `$0`, `$1` and the stack as it found them and returns no exit code, and `$IsPowerShellAvailable` is 2 after a PowerShell
   * availability probe that timed out. A custom script that pops a value after `KILL_PROCESS`, reads its exit code from `$0`, or runs
   * taskkill whenever `$IsPowerShellAvailable` is not 0 behaves differently.
   *
   * Only warns when a custom script is actually supplied, and not for the portable target, whose template has no running-app check.
   */
  private async warnAboutRunningAppCheckChange(): Promise<void> {
    if (this.isPortable) {
      return
    }
    // checked first: resolving the custom script is not free
    const limited = log.once("nsis-running-app-check")
    if (limited.isExhausted) {
      return
    }
    const hasCustomScript = (await this.resolveCustomIncludes()).length > 0 || (await this.packager.getResource(this.options.script, "installer.nsi")) != null
    if (!hasCustomScript) {
      return
    }
    limited.warn(
      {
        solution:
          "remove a Pop after !insertmacro KILL_PROCESS and read no exit code from $0 after it (insert a FIND_PROCESS to find out whether the app still runs), and run taskkill only where $IsPowerShellAvailable is 1",
      },
      "Since electron-builder v27, KILL_PROCESS of the NSIS running-app check leaves $0, $1 and the stack as it found them and returns no exit code, " +
        "and $IsPowerShellAvailable is 2 after a PowerShell availability probe that timed out: FIND_PROCESS then finds the app by image name through tasklist, " +
        "and KILL_PROCESS ends processes only through its path-filtered PowerShell command. " +
        "You ship a custom NSIS script (nsis.include / nsis.script), which may insert these macros. " +
        "See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-running-app-check"
    )
  }

  private async computeFinalScript(originalScript: string, isInstaller: boolean, archs: Map<Arch, string>): Promise<string> {
    const packager = this.packager
    const options = this.options
    const langConfigurator = new LangConfigurator(options)

    const scriptGenerator = new NsisScriptGenerator()
    const taskManager = new AsyncTaskManager(packager.cancellationToken)

    if (isInstaller) {
      // http://stackoverflow.com/questions/997456/nsis-license-file-based-on-language-selection
      taskManager.add(() => computeLicensePage(packager, options, scriptGenerator, langConfigurator.langs))
    }

    await taskManager.awaitTasks()

    if (this.isPortable) {
      return scriptGenerator.build() + originalScript
    }

    const preCompressedFileExtensions = this.getPreCompressedFileExtensions()
    if (preCompressedFileExtensions != null && preCompressedFileExtensions.length !== 0) {
      for (const [arch, dir] of archs.entries()) {
        await generateForPreCompressed(preCompressedFileExtensions, dir, arch, scriptGenerator)
      }
    }

    const fileAssociations = packager.fileAssociations
    if (fileAssociations.length !== 0) {
      scriptGenerator.include(path.join(path.join(nsisTemplatesDir, "include"), "FileAssociation.nsh"))
      const progIdMaker = new ProgIdMaker(this.appGuid, packager.appInfo.productFilename)
      await this.warnAboutProgIdFormatChange(fileAssociations, progIdMaker)
      if (isInstaller) {
        const registerFileAssociationsScript = new NsisScriptGenerator()
        for (const item of fileAssociations) {
          const extensions = asArray(item.ext).map(normalizeExt)
          for (const ext of extensions) {
            const customIcon = await packager.getResource(getPlatformIconFileName(item.icon, false), `${extensions[0]}.ico`)
            let installedIconPath = "$appExe,0"
            if (customIcon != null) {
              installedIconPath = `$INSTDIR\\resources\\${nsisEscapeString(path.basename(customIcon))}`
              registerFileAssociationsScript.file(installedIconPath, customIcon)
            }

            const progID = progIdMaker.progId(item.name || ext)
            const icon = `"${installedIconPath}"`
            const commandText = `"Open with ${nsisEscapeString(packager.appInfo.productName)}"`
            const command = '"$appExe $\\"%1$\\""'
            registerFileAssociationsScript.insertMacro(
              "APP_ASSOCIATE",
              `"${nsisEscapeString(ext)}" "${progID}" "${nsisEscapeString(item.description || "")}" ${icon} ${commandText} ${command}`
            )
          }
        }
        scriptGenerator.macro("registerFileAssociations", registerFileAssociationsScript)
      } else {
        const unregisterFileAssociationsScript = new NsisScriptGenerator()
        for (const item of fileAssociations) {
          for (const ext of asArray(item.ext).map(normalizeExt)) {
            unregisterFileAssociationsScript.insertMacro("APP_UNASSOCIATE", `"${nsisEscapeString(ext)}" "${progIdMaker.progId(item.name || ext)}"`)
          }
        }
        scriptGenerator.macro("unregisterFileAssociations", unregisterFileAssociationsScript)
      }
    }

    return scriptGenerator.build() + originalScript
  }
}

async function generateForPreCompressed(preCompressedFileExtensions: Array<string>, dir: string, arch: Arch, scriptGenerator: NsisScriptGenerator): Promise<void> {
  const resourcesDir = path.join(dir, "resources")
  const dirInfo = await statOrNull(resourcesDir)
  if (dirInfo == null || !dirInfo.isDirectory()) {
    return
  }

  const nodeModules = `${path.sep}node_modules`
  const preCompressedAssets = await walk(resourcesDir, (file, stat) => {
    if (stat.isDirectory()) {
      return !file.endsWith(nodeModules)
    } else {
      return preCompressedFileExtensions.some(it => file.endsWith(it))
    }
  })

  if (preCompressedAssets.length !== 0) {
    const macro = new NsisScriptGenerator()
    for (const file of preCompressedAssets) {
      macro.file(`$INSTDIR\\${nsisEscapeString(path.relative(dir, file).replace(/\//g, "\\"))}`, file)
    }
    scriptGenerator.macro(`customFiles_${Arch[arch]}`, macro)
  }
}

async function createPackageFileInfo(file: string): Promise<PackageFileInfo> {
  return {
    path: file,
    size: (await stat(file)).size,
    sha512: await hashFile(file),
  }
}
