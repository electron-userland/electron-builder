import { AllPublishOptions, newError } from "builder-util-runtime"
import { execFileSync } from "child_process"
import fsExtra from "fs-extra"
import { chmodSync, closeSync, copyFileSync, linkSync, openSync, readSync, renameSync, rmSync } from "fs"
import * as path from "path"
import { DownloadUpdateOptions, getCacheUpdateFileName } from "./AppUpdater.js"
import { BaseUpdater, InstallOptions } from "./BaseUpdater.js"
import { DifferentialDownloaderOptions } from "./differentialDownloader/DifferentialDownloader.js"
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "./differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js"
import { findFile, Provider, UPDATE_FILE_TYPE_DOCS, UPDATE_FILE_TYPE_HINT } from "./providers/Provider.js"
import { DOWNLOAD_PROGRESS, ResolvedUpdateFileInfo, DownloadExecutorResult } from "./types.js"
import { throwIfCancelled } from "./util.js"

// the ELF machine (e_machine) of the executables of each process.arch
const ELF_MACHINES: Partial<Record<string, number>> = { x64: 62, arm64: 183, ia32: 3, arm: 40 }

/**
 * Why `file` cannot replace the running AppImage, as an `ERR_UPDATER_INVALID_UPDATE_FILE` error, or `null` when it can: an AppImage is an ELF
 * executable, and its machine (`e_machine` of the ELF header, read in the byte order of its `EI_DATA`) is the one of the running app's arch.
 * An arch without an entry in ELF_MACHINES is not compared.
 * @param name The name of the update file in the error: the download checks a temporary file, which it names by the update's file name.
 * @internal
 */
export function appImageFileError(file: string, name = path.basename(file)): Error | null {
  const header = Buffer.alloc(20)
  const fd = openSync(file, "r")
  let length: number
  try {
    length = readSync(fd, header, 0, header.length, 0)
  } finally {
    closeSync(fd)
  }
  // EI_DATA: 1 for little-endian header fields, 2 for big-endian ones
  const byteOrder = header.readUInt8(5)
  if (length < header.length || header.readUInt32BE(0) !== 0x7f454c46 || (byteOrder !== 1 && byteOrder !== 2)) {
    return newError(
      `The update file ${name} is not an AppImage: it does not start with the header of an ELF executable. See ${UPDATE_FILE_TYPE_DOCS}`,
      "ERR_UPDATER_INVALID_UPDATE_FILE"
    )
  }
  const machine = byteOrder === 2 ? header.readUInt16BE(18) : header.readUInt16LE(18)
  const expected = ELF_MACHINES[process.arch]
  if (expected != null && machine !== expected) {
    return newError(
      `The update file ${name} is an AppImage for another architecture (ELF machine ${machine}), not for ${process.arch} (ELF machine ${expected}). See ${UPDATE_FILE_TYPE_DOCS}`,
      "ERR_UPDATER_INVALID_UPDATE_FILE"
    )
  }
  return null
}

export class AppImageUpdater extends BaseUpdater {
  constructor(options?: AllPublishOptions | null, app?: any) {
    super(options, app)
  }

  public isUpdaterActive(): boolean {
    if (process.env["APPIMAGE"] == null && !this.forceDevUpdateConfig) {
      if (process.env["SNAP"] == null) {
        this.log.warn("APPIMAGE env is not defined, current application is not an AppImage")
      } else {
        this.log.info("SNAP env is defined, updater is disabled")
      }
      return false
    }
    return super.isUpdaterActive()
  }

  // replacing the AppImage file needs no elevation, so the automatic install at startup is allowed
  protected get isAutoInstallOnNextLaunchSupported(): boolean {
    return true
  }

  protected findUpdateFile(files: Array<ResolvedUpdateFileInfo>): ResolvedUpdateFileInfo | null | undefined {
    return findFile(files, "AppImage")
  }

  /*** @private */
  protected doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions): Promise<DownloadExecutorResult> {
    const provider = downloadUpdateOptions.updateInfoAndProvider.provider
    const fileInfo = this.findUpdateFile(provider.resolveFiles(downloadUpdateOptions.updateInfoAndProvider.info))
    if (fileInfo == null) {
      return Promise.reject(
        newError(
          `No .AppImage file in the files of update ${downloadUpdateOptions.updateInfoAndProvider.info.version}. ${UPDATE_FILE_TYPE_HINT}`,
          "ERR_UPDATER_UPDATE_FILE_NOT_FOUND"
        )
      )
    }
    return this.executeDownload({
      fileExtension: "AppImage",
      fileInfo,
      downloadUpdateOptions,
      task: async (updateFile, downloadOptions) => {
        const oldFile = process.env["APPIMAGE"]
        if (oldFile == null) {
          throw newError("APPIMAGE env is not defined", "ERR_UPDATER_OLD_FILE_NOT_FOUND")
        }

        if (downloadUpdateOptions.disableDifferentialDownload || (await this.downloadDifferential(fileInfo, oldFile, updateFile, provider, downloadUpdateOptions))) {
          await this.httpExecutor.download(fileInfo.url, updateFile, downloadOptions)
        }
        // the update replaces the installed AppImage: a file that cannot run on this machine is never announced as downloaded
        const notAnAppImage = appImageFileError(updateFile, getCacheUpdateFileName(fileInfo, "AppImage"))
        if (notAnAppImage != null) {
          throw notAnAppImage
        }
      },
      // the same for an update that an earlier launch downloaded, before it is announced as downloaded
      verifyCachedFile: cachedFile => {
        const notAnAppImage = appImageFileError(cachedFile)
        return notAnAppImage == null ? Promise.resolve() : Promise.reject(notAnAppImage)
      },
      // deferred until after verification: the temporary path is predictable, so marking the AppImage executable
      // before it is verified would leave an unverified binary runnable for as long as verification takes
      afterVerification: updateFile => fsExtra.chmod(updateFile, 0o755),
    })
  }

  private async downloadDifferential(fileInfo: ResolvedUpdateFileInfo, oldFile: string, updateFile: string, provider: Provider<any>, downloadUpdateOptions: DownloadUpdateOptions) {
    try {
      const downloadOptions: DifferentialDownloaderOptions = {
        newUrl: fileInfo.url,
        oldFile,
        logger: this.log,
        newFile: updateFile,
        isUseMultipleRangeRequest: provider.isUseMultipleRangeRequest,
        requestHeaders: this.downloadRequestHeaders(fileInfo.url, downloadUpdateOptions),
        cancellationToken: downloadUpdateOptions.cancellationToken,
      }

      if (this.listenerCount(DOWNLOAD_PROGRESS) > 0) {
        downloadOptions.onProgress = it => this.emitDownloadProgress(it)
      }

      await new FileWithEmbeddedBlockMapDifferentialDownloader(fileInfo.info, this.httpExecutor, downloadOptions).download()
      return false
    } catch (e: any) {
      // a user cancellation is not a differential failure: no fallback to a full download
      throwIfCancelled(e, downloadUpdateOptions.cancellationToken)
      this.logDifferentialDownloadFallback(e)
      // during test (developer machine mac) we must throw error
      return process.platform === "linux"
    }
  }

  protected doInstall(options: InstallOptions): boolean {
    const appImageFile = process.env["APPIMAGE"]
    if (appImageFile == null) {
      throw newError("APPIMAGE env is not defined", "ERR_UPDATER_OLD_FILE_NOT_FOUND")
    }
    if (!path.isAbsolute(appImageFile) || appImageFile.includes("\0")) {
      throw newError(`APPIMAGE env is not a valid absolute path: "${appImageFile}"`, "ERR_UPDATER_OLD_FILE_NOT_FOUND")
    }

    const installerPath = this.installerPath
    if (installerPath == null) {
      this.dispatchError(new Error("No update filepath provided, can't quit and install"))
      return false
    }
    if (!this.verifyDownloadedUpdateBeforeInstall()) {
      return false
    }
    // checked here too: an update cached by an earlier launch is installed on the next launch without being downloaded again
    const notAnAppImage = appImageFileError(installerPath)
    if (notAnAppImage != null) {
      this.rejectDownloadedUpdate(notAnAppImage)
      return false
    }

    let destination: string
    const existingBaseName = path.basename(appImageFile)
    const newBaseName = path.basename(installerPath)
    // https://github.com/electron-userland/electron-builder/issues/2964
    // if no version in existing file name, it means that user wants to preserve current custom name.
    // The update's own name comes from the update info, or from the update cache for a pending update: it is used only when it names an AppImage that is not hidden
    if (newBaseName === existingBaseName || !/\d+\.\d+\.\d+/.test(existingBaseName) || !newBaseName.toLowerCase().endsWith(".appimage") || newBaseName.startsWith(".")) {
      // overwrite existing
      destination = appImageFile
    } else {
      destination = path.join(path.dirname(appImageFile), newBaseName)
    }

    // Stage the new AppImage next to the destination, then rename it over the destination. The rename is atomic, so the
    // installed AppImage is never missing: if anything fails, the user still has the old one. Replacing the file
    // (instead of writing into it) is safe while the old AppImage runs (https://stackoverflow.com/a/1712051/1910191).
    // No external command is used: PATH can hold the dead FUSE mount of an earlier AppImage launch, which makes every lookup fail.
    const staged = path.join(path.dirname(destination), `.${existingBaseName}.update`)
    rmSync(staged, { force: true })
    try {
      try {
        linkSync(installerPath, staged)
      } catch {
        // EXDEV (download cache on another filesystem) or a filesystem without hard links
        copyFileSync(installerPath, staged)
      }
      // executable whatever the mode of the update file: one cached by an earlier launch may have lost it
      chmodSync(staged, 0o755)
      renameSync(staged, destination)
    } catch (e: any) {
      rmSync(staged, { force: true })
      throw e
    }
    this.removeAfterInstall(installerPath)

    if (destination !== appImageFile) {
      this.emit("appimage-filename-updated", destination)
      this.removeAfterInstall(appImageFile)
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APPIMAGE_SILENT_INSTALL: "true",
    }

    if (options.isForceRunAfter) {
      // the AppImage is installed: a new one that does not start is reported as an error
      this.spawnLog(destination, [], env).catch((e: unknown) => this.dispatchError(e instanceof Error ? e : new Error(String(e))))
    } else {
      env.APPIMAGE_EXIT_AFTER_INSTALL = "true"
      execFileSync(destination, [], { env })
    }
    return true
  }

  // The new AppImage is already in place, so a leftover file must not fail the install and skip the relaunch.
  private removeAfterInstall(file: string) {
    try {
      rmSync(file, { force: true })
    } catch (e: any) {
      this.log.warn(`Cannot remove ${file} after install: ${e.message || e}`)
    }
  }
}
