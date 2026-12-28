import { Arch, defaultArchFromString, InvalidConfigurationError } from "builder-util"
import * as path from "path"
import { Platform, Target, TargetSpecificOptions } from "../core.js"
import { copyFiles, getFileMatchers } from "../fileMatcher.js"
import { PlatformPackager, trackPackWork } from "../platformPackager.js"
import { archive, ReplacedTarEntries, shouldPreserveSymlinks, tar } from "./archive.js"
import { appendBlockmap, createBlockmap } from "./differentialUpdateInfoBuilder.js"
import { hashFile } from "../util/hash.js"
import { getTrustedSourceRoots } from "../util/trustedSourceRoots.js"
import { getPackAppUpdatePublishConfiguration, writeAppUpdateYaml } from "../publish/PublishManager.js"
import _fsExtra from "fs-extra"
const { mkdir, outputFile, stat } = _fsExtra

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
      const isTarGzUpdate = this.isWriteUpdateInfo && packager.platform === Platform.LINUX && format === "tar.gz"
      if (isTarGzUpdate && !artifactName.endsWith(".tar.gz")) {
        throw new InvalidConfigurationError(
          `With linux.tarGzAutoUpdate, the artifactName of the tar.gz target has to end with ".tar.gz", but it is "${artifactName}": electron-updater finds the archive by that extension.`
        )
      }

      await packager.emitArtifactBuildStarted({
        targetPresentableName: `${isMac ? "macOS " : ""}${format}`,
        file: artifactPath,
        arch,
      })
      let updateInfo: any = null
      if (format.startsWith("tar.")) {
        const replacedEntries = isTarGzUpdate ? await this.tarGzUpdateResources(appOutDir, arch) : null
        await tar({
          replacedEntries,
          compression: packager.compression,
          format,
          outFile: artifactPath,
          dirToArchive: appOutDir,
          isMacApp: isMac,
          tempDirManager: packager.tempDirManager,
          archiveToolset: packager.config.toolsets?.archive,
          buildResourcesDir: packager.buildResourcesDir,
        })
        if (replacedEntries != null) {
          // with a size, electron-updater stops a download that gets larger than the archive
          updateInfo = { sha512: await hashFile(artifactPath), size: (await stat(artifactPath)).size }
        }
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

        const archiveOptions = {
          compression: packager.compression,
          withoutDir,
          preserveSymlinks: shouldPreserveSymlinks(packager.platform),
          externalLinks: await packager.getExternalLinkPolicy(),
        }
        await archive(format, artifactPath, dirToArchive, archiveOptions)

        if (this.isWriteUpdateInfo && format === "zip") {
          if (isMac) {
            updateInfo = await createBlockmap(artifactPath, this, packager, artifactName, arch)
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

  /**
   * The files that make an app installed from this tar.gz archive updatable by electron-updater's `TarGzUpdater` (`linux.tarGzAutoUpdate`):
   * `resources/app-update.yml`, `resources/package-type` = `tar.gz` and `resources/package-files.json` (everything the archive contains: the
   * updater replaces the install only when it holds nothing else), or `null` without `publish`. They are written into a directory of
   * their own and put into the archive in place of the app dir's files of the same paths: the app dir is shared with the other targets of
   * the pack, which may be archiving or packaging it at the same time (an AppImage would otherwise ship this package type).
   */
  private async tarGzUpdateResources(appOutDir: string, arch: Arch): Promise<ReplacedTarEntries | null> {
    const packager = this.packager
    const publishConfig = await getPackAppUpdatePublishConfiguration(packager, packager.getPackTargets(appOutDir, arch) ?? [this], arch, false)
    if (publishConfig == null) {
      return null
    }
    const dir = await packager.tempDirManager.getTempDir({ prefix: "tar-gz-update" })
    const resourcesPath = path.relative(appOutDir, packager.getResourcesDir(appOutDir))
    const resourcesDir = path.join(dir, resourcesPath)
    await mkdir(resourcesDir, { recursive: true })
    await writeAppUpdateYaml(resourcesDir, publishConfig)
    await outputFile(path.join(resourcesDir, "package-type"), "tar.gz")
    const toEntry = (name: string) => path.join(resourcesPath, name).split(path.sep).join("/")
    return { cwd: dir, paths: [toEntry("app-update.yml"), toEntry("package-type")], fileListPath: toEntry("package-files.json") }
  }
}
