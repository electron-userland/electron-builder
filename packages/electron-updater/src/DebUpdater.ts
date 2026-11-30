import { AllPublishOptions, newError } from "builder-util-runtime"
import { link, rm } from "fs/promises"
import * as path from "path"
import { AppAdapter } from "./AppAdapter.js"
import { DownloadUpdateOptions } from "./AppUpdater.js"
import { findFile } from "./providers/Provider.js"
import { DOWNLOAD_PROGRESS, Logger, DownloadExecutorResult, ResolvedUpdateFileInfo } from "./types.js"
import { InstallPlan, isSupportedPackageManager, LinuxUpdater, runInstallPlan } from "./LinuxUpdater.js"

const DEB_PACKAGE_MANAGERS = ["dpkg", "apt"] as const

const CACHED_DEB = "update.deb"

export class DebUpdater extends LinuxUpdater {
  constructor(options?: AllPublishOptions | null, app?: AppAdapter) {
    super(options, app)
  }

  protected findUpdateFile(files: Array<ResolvedUpdateFileInfo>): ResolvedUpdateFileInfo | null | undefined {
    return findFile(files, "deb", ["AppImage", "rpm", "pacman"])
  }

  /*** @private */
  protected doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions): Promise<DownloadExecutorResult> {
    const provider = downloadUpdateOptions.updateInfoAndProvider.provider
    const fileInfo = this.findUpdateFile(provider.resolveFiles(downloadUpdateOptions.updateInfoAndProvider.info))
    if (fileInfo == null) {
      return Promise.reject(newError(`No .deb file in the files of update ${downloadUpdateOptions.updateInfoAndProvider.info.version}`, "ERR_UPDATER_UPDATE_FILE_NOT_FOUND"))
    }
    const useBlockMap = !downloadUpdateOptions.disableDifferentialDownload && fileInfo.info.blockMapSha512 != null
    return this.executeDownload({
      fileExtension: "deb",
      fileInfo,
      downloadUpdateOptions,
      task: async (updateFile, downloadOptions) => {
        if (useBlockMap && !(await this.differentialDownloadInstaller(fileInfo, downloadUpdateOptions, updateFile, provider, CACHED_DEB))) {
          return
        }
        if (this.listenerCount(DOWNLOAD_PROGRESS) > 0) {
          downloadOptions.onProgress = it => this.emitDownloadProgress(it)
        }
        await this.httpExecutor.download(fileInfo.url, updateFile, downloadOptions)
      },
      afterVerification: async verifiedFile => {
        const cachedDeb = path.join(this.downloadedUpdateHelper!.cacheDir, CACHED_DEB)
        try {
          await rm(cachedDeb, { force: true })
          if (useBlockMap) {
            // dpkg unpacks the archive. Keep its bytes across pending-cache cleanup without making a second copy.
            await link(verifiedFile, cachedDeb)
          }
        } catch (error) {
          this.log.warn(`Cannot refresh the cached .deb for the next differential update: ${error}`)
        }
      },
    })
  }

  protected resolveInstallPlan(installerPath: string): InstallPlan {
    if (!this.hasCommand("dpkg") && !this.hasCommand("apt")) {
      throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.")
    }
    const packageManager = this.detectPackageManager([...DEB_PACKAGE_MANAGERS])
    if (!isSupportedPackageManager(packageManager, DEB_PACKAGE_MANAGERS)) {
      throw new Error(`Package manager ${packageManager} not supported`)
    }
    return DebUpdater.planInstall(packageManager, installerPath, this.log, this.allowUnverifiedLinuxPackages)
  }

  static installWithCommandRunner(
    packageManager: "dpkg" | "apt",
    installerPath: string,
    commandRunner: (commandWithArgs: string[]) => void,
    logger: Logger,
    allowUnverified = true
  ) {
    runInstallPlan(DebUpdater.planInstall(packageManager, installerPath, logger, allowUnverified), commandRunner, logger)
  }

  static planInstall(packageManager: "dpkg" | "apt", installerPath: string, logger: Logger, allowUnverified = true): InstallPlan {
    if (packageManager === "dpkg") {
      if (!allowUnverified) {
        logger.warn(
          "allowUnverifiedLinuxPackages=false has no effect when installing with dpkg: dpkg performs no signature verification. Enforcing .deb signature verification requires a debsig-verify/debsigs policy on the target system."
        )
      }
      // dpkg performs no signature verification regardless of allowUnverified, and cannot resolve
      // dependencies: apt-get repairs them when the install fails because of a missing one
      return {
        execCommand: ["dpkg", "-i", installerPath],
        recoveryMessage: "dpkg installation failed, trying to fix broken dependencies with apt-get",
        recoveryChain: [{ execCommand: ["apt-get", "install", "-f", "-y"] }],
      }
    }
    if (packageManager === "apt") {
      // apt checks no signature on a local .deb file: --allow-unauthenticated only affects dependencies it fetches from repositories
      if (allowUnverified) {
        logger.info(
          "Installing a local .deb with apt; apt verifies no signature on a local .deb file, and dependencies from unauthenticated repositories are accepted (allowUnverifiedLinuxPackages=true). The package is checked only against the sha512 in the update manifest."
        )
      } else {
        logger.warn(
          "allowUnverifiedLinuxPackages=false does not verify the .deb itself when installing with apt: apt verifies no signature on a local .deb file and only refuses dependencies from unauthenticated repositories. Enforcing .deb signature verification requires a debsig-verify/debsigs policy on the target system."
        )
      }
      return {
        execCommand: [
          "apt",
          "install",
          "-y",
          ...(allowUnverified ? ["--allow-unauthenticated"] : []), // accepts dependencies from unauthenticated repositories; the local .deb is not verified either way
          "--allow-downgrades", // allow lower version installs
          "--allow-change-held-packages",
          installerPath,
        ],
      }
    }
    throw new Error(`Package manager ${packageManager} not supported`)
  }
}
