import { Arch, defaultArchFromString, exists, InvalidConfigurationError, log } from "builder-util"
import { stat } from "fs/promises"
import * as path from "path"
import { Platform, Target, TargetSpecificOptions } from "../core.js"
import { copyFiles, getFileMatchers } from "../fileMatcher.js"
import { PlatformPackager, trackPackWork } from "../platformPackager.js"
import { archive, ArchiveOptions, setZipEntryTime, shouldPreserveSymlinks, tar } from "./archive.js"
import { appendBlockmap, createBlockmap, getBlockMapFormat, installerBlockMapOptions, locateStoredMembers } from "./differentialUpdateInfoBuilder.js"
import { getTrustedSourceRoots } from "../util/trustedSourceRoots.js"
import { isMacZipDifferentialSupported, MAC_ZIP_DIFFERENTIAL_MIN_UPDATER, resolveElectronUpdaterCompatibility } from "../util/electronUpdaterCompatibility.js"

/** The member `mac.differentialPackage: "store-asar"` keeps uncompressed in the update zip, relative to the `.app` bundle. */
export const MAC_STORED_ASAR_PATH = "Contents/Resources/app.asar"

/**
 * Every member `mac.differentialPackage: "store-asar"` keeps uncompressed, relative to the `.app` bundle. A universal app whose
 * slices have different asars (`mac.universal.mergeASARs: false`) has its code in `app-x64.asar` and `app-arm64.asar`, and
 * `app.asar` is then only the shim `@electron/universal` generates to pick one of them.
 */
export const MAC_STORED_ASAR_PATHS = [MAC_STORED_ASAR_PATH, "Contents/Resources/app-x64.asar", "Contents/Resources/app-arm64.asar"]

const MAC_STORE_ASAR_DOCS_URL = "https://www.electron.build/docs/features/auto-update#differential-updates-blockmap"

export class ArchiveTarget extends Target {
  readonly options: TargetSpecificOptions

  constructor(
    name: string,
    readonly outDir: string,
    private readonly packager: PlatformPackager<any>,
    private readonly isWriteUpdateInfo = false
  ) {
    super(name)
    this.options = (this.packager.config as any)[this.name]

    // fails before packaging: an updater that downloads the zip in full only pays for the stored asar
    if (this.isStoreAsar) {
      const range = resolveElectronUpdaterCompatibility(packager.platformOptions, packager.config)
      if (!isMacZipDifferentialSupported(range)) {
        throw new InvalidConfigurationError(
          `mac.differentialPackage "store-asar" needs electron-updater ${MAC_ZIP_DIFFERENTIAL_MIN_UPDATER} or later in the installed apps (earlier versions download the ` +
            `macOS zip in full), but electronUpdaterCompatibility "${range}" includes earlier versions. Raise electronUpdaterCompatibility once your installed apps ` +
            `ship electron-updater ${MAC_ZIP_DIFFERENTIAL_MIN_UPDATER}, or remove mac.differentialPackage. See ${MAC_STORE_ASAR_DOCS_URL}`
        )
      }
    }
  }

  /** `mac.differentialPackage: "store-asar"`, for the zip electron-updater downloads (not a zip of another platform, nor 7z or tar). */
  private get isStoreAsar(): boolean {
    return this.isWriteUpdateInfo && this.name === "zip" && this.packager.platform === Platform.MAC && this.packager.platformOptions.differentialPackage === "store-asar"
  }

  /** The asars of the bundle `appPath` to store (`MAC_STORED_ASAR_PATHS`); none (with a warning) when the app has no `app.asar`. */
  private async findAsarsToStore(appPath: string): Promise<Array<string>> {
    const asarFile = path.join(appPath, MAC_STORED_ASAR_PATH)
    const asarFiles: Array<string> = []
    for (const candidate of MAC_STORED_ASAR_PATHS) {
      const file = path.join(appPath, candidate)
      if (await exists(file)) {
        asarFiles.push(file)
      }
    }
    if (asarFiles.length > 0) {
      return asarFiles
    }
    // once per process: the zip of every arch is built with the same asar setting
    log
      .once("mac-store-asar-without-asar")
      .warn(
        { reason: `${MAC_STORED_ASAR_PATH} not found (e.g. asar is disabled)`, file: log.filePath(asarFile) },
        'mac.differentialPackage "store-asar" stores nothing, the zip only gets fixed entry times'
      )
    return asarFiles
  }

  get writesUpdateInfo(): boolean {
    return this.isWriteUpdateInfo
  }

  async build(appOutDir: string, arch: Arch): Promise<any> {
    const packager = this.packager
    const isMac = packager.platform === Platform.MAC
    const format = this.name

    let defaultPattern: string
    const defaultArch: Arch = defaultArchFromString(packager.platformOptions.defaultArch)
    if (packager.platform === Platform.LINUX) {
      // tslint:disable-next-line:no-invalid-template-strings
      defaultPattern = "${name}-${version}" + (arch === defaultArch ? "" : "-${arch}") + ".${ext}"
    } else {
      // tslint:disable-next-line:no-invalid-template-strings
      defaultPattern = "${productName}-${version}" + (arch === defaultArch ? "" : "-${arch}") + "-${os}.${ext}"
    }

    const work = (async () => {
      const artifactName = packager.expandArtifactNamePattern(this.options, format, arch, defaultPattern, false)
      const artifactPath = path.join(this.outDir, artifactName)

      await packager.emitArtifactBuildStarted({
        targetPresentableName: `${isMac ? "macOS " : ""}${format}`,
        file: artifactPath,
        arch,
      })
      let updateInfo: any = null
      if (format.startsWith("tar.")) {
        await tar({
          compression: packager.compression,
          format,
          outFile: artifactPath,
          dirToArchive: appOutDir,
          isMacApp: isMac,
          tempDirManager: packager.tempDirManager,
          archiveToolset: packager.config.toolsets?.archive,
          buildResourcesDir: packager.buildResourcesDir,
        })
      } else {
        let withoutDir = !isMac
        let dirToArchive = appOutDir
        if (isMac) {
          dirToArchive = path.dirname(appOutDir)
          const fileMatchers = getFileMatchers(packager.config, "extraDistFiles", dirToArchive, packager.createGetFileMatchersOptions(this.outDir, arch, packager.platformOptions))
          if (fileMatchers == null) {
            dirToArchive = appOutDir
          } else {
            await copyFiles(fileMatchers, null, true, {
              roots: [dirToArchive, this.outDir],
              allowedSymlinkRoots: await getTrustedSourceRoots(packager),
              externalLinks: await packager.getExternalLinkPolicy(),
            })
            withoutDir = true
          }
        }

        const archiveOptions: ArchiveOptions = {
          compression: packager.compression,
          withoutDir,
          preserveSymlinks: shouldPreserveSymlinks(packager.platform),
          externalLinks: await packager.getExternalLinkPolicy(),
        }
        // Opt-in via mac.differentialPackage: "store-asar" — the asar a byte-stable Copy member and no entry times, so a
        // differential update pays for the changed blocks only (see the option's docs). The block map chunks the asar finer.
        const storedAsars = this.isStoreAsar ? await this.findAsarsToStore(appOutDir) : []
        if (this.isStoreAsar) {
          archiveOptions.fixedTimestamps = true
          archiveOptions.storedPaths = storedAsars.map(it => path.relative(dirToArchive, it))
        }
        await archive(format, artifactPath, dirToArchive, archiveOptions)
        if (this.isStoreAsar) {
          // the bundle directory keeps its date: LaunchServices reads Info.plist again only when that date changed (see setZipEntryTime)
          await setZipEntryTime(artifactPath, `${path.basename(appOutDir)}/`, (await stat(appOutDir)).mtime)
        }

        if (this.isWriteUpdateInfo && format === "zip") {
          if (isMac) {
            const storedMembers = storedAsars.length === 0 ? [] : await locateStoredMembers(artifactPath, storedAsars)
            const blockMapOptions = await installerBlockMapOptions(artifactPath, storedMembers, [], getBlockMapFormat(packager))
            updateInfo = await createBlockmap(artifactPath, this, packager, artifactName, arch, blockMapOptions)
          } else {
            updateInfo = await appendBlockmap(artifactPath)
          }
        }
      }

      await packager.emitArtifactBuildCompleted({
        updateInfo,
        file: artifactPath,
        // tslint:disable-next-line:no-invalid-template-strings
        safeArtifactName: packager.computeSafeArtifactName(
          artifactName,
          format,
          arch,
          false,
          packager.platformOptions.defaultArch,
          defaultPattern.replace("${productName}", "${name}")
        ),
        target: this,
        arch,
        packager,
        isWriteUpdateInfo: this.isWriteUpdateInfo,
      })
    })()
    this.buildQueueManager.addTask(work)
    // a target writing into appOutDir (Squirrel.Windows) waits for the archive
    trackPackWork(packager, appOutDir, work)
    return Promise.resolve()
  }
}
