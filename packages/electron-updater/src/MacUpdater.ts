import { createRequire } from "node:module"
import { AllPublishOptions, newError } from "builder-util-runtime"
import { urlWithoutQuery } from "builder-util-runtime/internal"

// import.meta is empty when a bundler inlines this module into a CommonJS bundle; Electron resolves "electron" from any base path
const require = createRequire(import.meta.url ?? process.execPath)
import fsExtra from "fs-extra"
import { accessSync, constants, createReadStream, realpathSync } from "fs"
import * as path from "path"
import { createServer, IncomingMessage, Server, ServerResponse } from "http"
import { downloadMacZip, getMacZipCheckpoint } from "./macZipDownload.js"
import { AppAdapter } from "./AppAdapter.js"
import { AppUpdater, DownloadUpdateOptions } from "./AppUpdater.js"
import { QuitAndInstallOptions, ResolvedUpdateFileInfo, DownloadExecutorResult } from "./types.js"
import { UpdateDownloadedEvent } from "./types.js"
import { findFile, namesArchOf, UPDATE_FILE_TYPE_HINT } from "./providers/Provider.js"
type AutoUpdater = Electron.AutoUpdater
import { execFileSync } from "child_process"
import { randomBytes, timingSafeEqual } from "crypto"

const INSTALL_ACCESS_DOCS = "https://www.electron.build/docs/features/auto-update#macos-install-access"
const READ_ONLY_VOLUME_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#macos-read-only-volume"

/** Whether the current user can replace the app bundle with an update, see {@link MacUpdater.installAccess}. */
export interface MacInstallAccess {
  /** The app bundle that an update replaces. {@link MacUpdater.installAccess} resolves symlinks; {@link MacUpdater.installAccessOf} returns the path it was given. */
  readonly bundlePath: string
  /**
   * - `writable`: nothing was found that keeps the current user from replacing the bundle; the update installs without a prompt.
   * - `administrator-required`: the current user cannot write to the bundle or to its folder (an app installed by an MDM tool, from a
   *   pkg or by another user, or a standard user's app in `/Applications`). Squirrel.Mac then asks for an administrator's name and
   *   password once the update is downloaded, and installs nothing without them; see {@link MacUpdater.allowAdministratorPrompt}.
   * - `read-only-volume`: the bundle is on a read-only volume (a mounted disk image, an app that macOS runs translocated). It cannot
   *   be updated there; `downloadUpdate` rejects with `ERR_UPDATER_MAC_READ_ONLY_VOLUME` before it downloads anything.
   */
  readonly status: "writable" | "administrator-required" | "read-only-volume"
  /** What the current user cannot write to; `null` when `status` is `writable`. */
  readonly reason: string | null
}

export class MacUpdater extends AppUpdater {
  private readonly nativeUpdater: AutoUpdater = require("electron").autoUpdater

  private squirrelDownloadedUpdate = false

  /**
   * Whether an update may be downloaded when installing it needs an administrator ({@link installAccess} reports
   * `administrator-required`): Squirrel.Mac then asks for an administrator's name and password as soon as it has the update.
   * Set it to `false` in a build that an MDM tool or an administrator installs and updates: `downloadUpdate` then rejects with
   * `ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR` before it downloads anything, and no prompt is shown.
   * @default true
   */
  allowAdministratorPrompt = true

  private server?: Server

  constructor(options?: AllPublishOptions, app?: AppAdapter) {
    super(options, app)

    this.nativeUpdater.on("error", it => {
      this.log.warn(it)
      this.emit("error", it)
    })
    this.nativeUpdater.on("update-downloaded", () => {
      this.squirrelDownloadedUpdate = true
      this.log.debug("nativeUpdater.update-downloaded")
    })
  }

  /** Filters update files to the appropriate architecture.
   * On arm64 Macs (including Rosetta), arm64 files are preferred when available.
   * On x64 Macs, arm64 files are excluded. */
  protected static filterFilesForArch(files: ResolvedUpdateFileInfo[], isArm64Mac: boolean): ResolvedUpdateFileInfo[] {
    // as in findFile: a directory that every file is in (a private GitHub repository, a feed's base path) may be named for arm64
    const namesArch = namesArchOf(files)
    const isArm64File = (file: ResolvedUpdateFileInfo) => namesArch(file, "arm64")
    if (isArm64Mac && files.some(isArm64File)) {
      return files.filter(file => isArm64Mac === isArm64File(file))
    }
    return files.filter(file => !isArm64File(file))
  }

  /**
   * Whether the current user can replace the app bundle at `bundlePath`, after the rule Squirrel.Mac installs with: it needs write access
   * to the bundle and, unless `ignoreParent` (the `SquirrelMacEnableDirectContentsWrite` user default, which Squirrel.Mac honours for
   * this from Electron 44 on), to the folder that holds it; otherwise it asks for an administrator. Only reads access rights
   * (`access(2)` with `W_OK`), writes nothing and runs no program.
   * Like Squirrel.Mac, an answer that cannot be had (a missing path, any error other than `EACCES`, `EPERM` and `EROFS`) counts as writable.
   *
   * Two differences from Squirrel.Mac: `bundlePath` is taken as given, symlinks in it are not resolved; and an access control list
   * that denies `delete_child` on the bundle or its folder is not detected (`access(2)` does not ask for that right), so such an
   * install is reported as `writable` and Squirrel.Mac can still ask for an administrator.
   */
  static installAccessOf(bundlePath: string, options: { readonly ignoreParent?: boolean } = {}): MacInstallAccess {
    const refusal = (target: string): string | null => {
      try {
        accessSync(target, constants.W_OK)
      } catch (e: unknown) {
        const code: unknown = e instanceof Error && "code" in e ? e.code : null
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
          return code
        }
      }
      return null
    }

    const bundleRefusal = refusal(bundlePath)
    if (bundleRefusal === "EROFS") {
      return { bundlePath, status: "read-only-volume", reason: `${bundlePath} is on a read-only volume` }
    }
    if (bundleRefusal != null) {
      return { bundlePath, status: "administrator-required", reason: `the current user cannot write to ${bundlePath}` }
    }
    const parent = path.dirname(bundlePath)
    if (options.ignoreParent !== true && refusal(parent) != null) {
      return { bundlePath, status: "administrator-required", reason: `the current user cannot write to ${parent}, the folder of the app` }
    }
    return { bundlePath, status: "writable", reason: null }
  }

  /**
   * Whether the current user can replace the running app bundle with an update, without downloading or changing anything. Call it
   * before an update check to tell an install that an MDM tool or an administrator manages (see {@link MacInstallAccess.status}), for
   * example to hide the app's update UI there. An access control list that denies `delete_child` is not detected, see
   * {@link installAccessOf}.
   */
  installAccess(): MacInstallAccess {
    // <bundle>.app/Contents/MacOS/<executable>; Squirrel.Mac replaces the bundle that the path leads to through symlinks
    let executable = process.execPath
    try {
      executable = realpathSync(executable)
    } catch (e: unknown) {
      this.log.debug(`Cannot resolve ${executable}: ${e instanceof Error ? e.message : String(e)}`)
    }
    // with this user default Squirrel.Mac writes into the bundle and leaves its folder alone. Only from Electron 44 on: the Squirrel.Mac
    // of Electron 43 and earlier reads the default but still asks for an administrator when the folder is not writable
    let ignoreParent = false
    if (Number.parseInt(process.versions.electron ?? "", 10) >= 44) {
      try {
        ignoreParent = require("electron").systemPreferences?.getUserDefault("SquirrelMacEnableDirectContentsWrite", "boolean") === true
      } catch (e: unknown) {
        this.log.debug(`Cannot read the SquirrelMacEnableDirectContentsWrite user default: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return MacUpdater.installAccessOf(path.resolve(executable, "..", "..", ".."), { ignoreParent })
  }

  private closeServerIfExists() {
    if (this.server) {
      this.log.debug("Closing proxy server")
      this.server.close(err => {
        if (err) {
          this.log.debug("proxy server wasn't already open, probably attempted closing again as a safety check before quit")
        }
      })
    }
  }

  protected async doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions): Promise<DownloadExecutorResult> {
    const installAccess = this.installAccess()
    if (installAccess.status === "read-only-volume") {
      // Squirrel.Mac refuses it as well, but only once it is handed the downloaded update
      throw newError(
        `The update is not downloaded: ${installAccess.reason} (a mounted disk image, or the read-only copy that macOS runs an app from when it is started from the Downloads folder or a disk image), and Squirrel.Mac installs no update there. electron-updater 7 (electron-builder v27) reports this before the download instead of after it. Move the app out of the disk image or the Downloads folder (to /Applications, or to ~/Applications for a user who is not an administrator) and start it from there. ${READ_ONLY_VOLUME_DOCS}`,
        "ERR_UPDATER_MAC_READ_ONLY_VOLUME"
      )
    }
    if (installAccess.status === "administrator-required") {
      if (this.allowAdministratorPrompt === false) {
        // before the download and before Squirrel.Mac gets anything: it shows the prompt as soon as it has the update
        throw newError(
          `The update is not downloaded: ${installAccess.reason}, so installing it would ask for an administrator's name and password, and allowAdministratorPrompt is false. Updates for this install of ${installAccess.bundlePath} come from whoever installed it (the MDM tool or the administrator); to let the app update itself, reinstall it for the current user. ${INSTALL_ACCESS_DOCS}`,
          "ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR"
        )
      }
      this.limitedLogger("mac-install-administrator-required").warn(
        `The update of ${installAccess.bundlePath} needs an administrator: ${installAccess.reason}, so Squirrel.Mac asks for an administrator's name and password ("An update is ready to install.") once the update is downloaded, and installs nothing without them. Where an MDM tool or an administrator installs the app, set allowAdministratorPrompt = false so that the update fails before the download instead, or check installAccess() before an update check. ${INSTALL_ACCESS_DOCS}`
      )
    }

    let files = downloadUpdateOptions.updateInfoAndProvider.provider.resolveFiles(downloadUpdateOptions.updateInfoAndProvider.info)

    // detect if we are running inside Rosetta emulation
    const sysctlRosettaInfoKey = "sysctl.proc_translated"
    let isRosetta = false
    try {
      this.log.debug("Checking for macOS Rosetta environment")
      // by absolute path, like uname below
      const result = execFileSync("/usr/sbin/sysctl", [sysctlRosettaInfoKey], { encoding: "utf8" })
      isRosetta = result.includes(`${sysctlRosettaInfoKey}: 1`)
      this.log.info(`Checked for macOS Rosetta environment (isRosetta=${isRosetta})`)
    } catch (e: any) {
      this.log.warn(`sysctl shell command to check for macOS Rosetta environment failed: ${e}`)
    }

    let isArm64Mac = false
    try {
      this.log.debug("Checking for arm64 in uname")
      const result = execFileSync("/usr/bin/uname", ["-a"], { encoding: "utf8" })
      const isArm = result.includes("ARM")
      this.log.info(`Checked 'uname -a': arm64=${isArm}`)
      isArm64Mac = isArm64Mac || isArm
    } catch (e: any) {
      this.log.warn(`uname shell command to check for arm64 failed: ${e}`)
    }

    isArm64Mac = isArm64Mac || process.arch === "arm64" || isRosetta

    // allow arm64 macs to install universal or rosetta2(x64) - https://github.com/electron-userland/electron-builder/pull/5524
    files = MacUpdater.filterFilesForArch(files, isArm64Mac)

    const zipFileInfo = findFile(files, "zip")

    if (zipFileInfo == null) {
      // the file URLs without their query
      throw newError(
        `ZIP file not provided: ${files.length === 0 ? "no files" : files.map(it => urlWithoutQuery(it.url)).join(", ")}. ${UPDATE_FILE_TYPE_HINT}`,
        "ERR_UPDATER_ZIP_FILE_NOT_FOUND"
      )
    }

    const provider = downloadUpdateOptions.updateInfoAndProvider.provider
    const CURRENT_MAC_APP_ZIP_FILE_NAME = "update.zip"

    return this.executeDownload({
      fileExtension: "zip",
      fileInfo: zipFileInfo,
      downloadUpdateOptions,
      task: async (destinationFile, downloadOptions) => {
        const { cacheDir } = await this.getOrCreateDownloadHelper()
        const checkpoint = await getMacZipCheckpoint(cacheDir, zipFileInfo.info)
        const cachedUpdateFilePath = path.join(cacheDir, CURRENT_MAC_APP_ZIP_FILE_NAME)
        const canDifferentialDownload = () => {
          if (!fsExtra.pathExistsSync(cachedUpdateFilePath)) {
            this.log.info("Unable to locate previous update.zip for differential download (is this first install?), falling back to full download")
            return false
          }
          return !downloadUpdateOptions.disableDifferentialDownload
        }
        let differentialDownloadFailed = true
        if ((checkpoint == null || !(await fsExtra.pathExists(checkpoint))) && canDifferentialDownload()) {
          differentialDownloadFailed = await this.differentialDownloadInstaller(zipFileInfo, downloadUpdateOptions, destinationFile, provider, CURRENT_MAC_APP_ZIP_FILE_NAME)
          // only report a result when a differential download was actually attempted
          this.log.info(`Differential download ${differentialDownloadFailed ? "failed" : "succeeded"}`)
        }

        if (differentialDownloadFailed) {
          await downloadMacZip(this.httpExecutor, zipFileInfo, destinationFile, downloadOptions, checkpoint)
        }
      },
      done: async event => {
        if (!downloadUpdateOptions.disableDifferentialDownload) {
          try {
            const cachedUpdateFilePath = path.join((await this.getOrCreateDownloadHelper()).cacheDir, CURRENT_MAC_APP_ZIP_FILE_NAME)
            await fsExtra.copyFile(event.downloadedFile, cachedUpdateFilePath)
          } catch (error: any) {
            this.log.warn(`Unable to copy file for caching for future differential downloads: ${error.message}`)
          }
        }
        return this.updateDownloaded(zipFileInfo, event)
      },
    })
  }

  private async updateDownloaded(zipFileInfo: ResolvedUpdateFileInfo, event: UpdateDownloadedEvent): Promise<void> {
    const downloadedFile = event.downloadedFile
    const updateFileSize = zipFileInfo.info.size ?? (await fsExtra.stat(downloadedFile)).size

    const logContext = `fileToProxy=${urlWithoutQuery(zipFileInfo.url)}`
    this.closeServerIfExists()
    this.log.debug(`Creating proxy server for native Squirrel.Mac (${logContext})`)
    const server = createServer()
    this.server = server
    this.log.debug(`Proxy server for native Squirrel.Mac is created (${logContext})`)
    server.on("close", () => {
      this.log.info(`Proxy server for native Squirrel.Mac is closed (${logContext})`)
    })

    // must be called after server is listening, otherwise address is null
    const getServerUrl = (s: Server): string => {
      const address = s.address()
      if (typeof address === "string") {
        return address
      }
      return `http://127.0.0.1:${address?.port}`
    }

    return await new Promise<void>((resolve, reject) => {
      // hex, so the password can sit unencoded in the userinfo of the zip URL handed to Squirrel.Mac below
      const pass = randomBytes(64).toString("hex")
      const authInfo = Buffer.from(`autoupdater:${pass}`, "ascii")
      const expectedAuthorization = Buffer.from(`Basic ${authInfo.toString("base64")}`, "ascii")

      // a fresh path per download; the credentials above, not this path, are what guard the zip
      const fileUrl = `/${randomBytes(64).toString("hex")}.zip`
      server.on("request", (request: IncomingMessage, response: ServerResponse) => {
        const requestUrl = request.url ?? ""
        this.log.debug(`Proxy server for native Squirrel.Mac: ${requestUrl} requested`)

        // every route requires the credentials. Squirrel.Mac sends the setFeedURL headers only with the feed request:
        // it requests the zip without them, then answers this challenge with the credentials in the zip URL
        const authorization = Buffer.from(request.headers.authorization ?? "", "utf8")
        // timingSafeEqual throws on a length mismatch; the expected length is not secret
        if (authorization.length !== expectedAuthorization.length || !timingSafeEqual(authorization, expectedAuthorization)) {
          response.writeHead(401, "Invalid Authentication Credentials", { "WWW-Authenticate": 'Basic realm="electron-updater"' })
          response.end()
          this.log.debug("Proxy server for native Squirrel.Mac: request without valid credentials rejected")
          return
        }

        // Squirrel.Mac only GETs the feed and the zip; any other method (a HEAD would end like a served zip) must not complete the download
        if (request.method !== "GET") {
          response.writeHead(405, { Allow: "GET" })
          response.end()
          this.log.debug(`Proxy server for native Squirrel.Mac: ${request.method ?? "unknown"} method rejected`)
          return
        }

        if (requestUrl === "/") {
          const zipUrl = new URL(fileUrl, getServerUrl(server))
          zipUrl.username = "autoupdater"
          zipUrl.password = pass
          const data = Buffer.from(JSON.stringify({ url: zipUrl.href }))
          response.writeHead(200, { "Content-Type": "application/json", "Content-Length": data.length })
          response.end(data)
          return
        }

        if (!requestUrl.startsWith(fileUrl)) {
          this.log.warn(`${requestUrl} requested, but not supported`)
          response.writeHead(404)
          response.end()
          return
        }

        this.log.debug(`Proxy server for native Squirrel.Mac: serving ${downloadedFile}`)

        let errorOccurred = false
        response.on("finish", () => {
          if (!errorOccurred) {
            this.nativeUpdater.removeListener("error", reject)
            resolve()
          }
        })

        const readStream = createReadStream(downloadedFile)
        readStream.on("error", error => {
          try {
            response.end()
          } catch (e: any) {
            this.log.warn(`cannot end response: ${e}`)
          }
          errorOccurred = true
          this.nativeUpdater.removeListener("error", reject)
          reject(new Error(`Cannot pipe "${downloadedFile}": ${error}`))
        })

        response.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": updateFileSize,
        })
        readStream.pipe(response)
      })

      server.on("error", error => {
        this.nativeUpdater.removeListener("error", reject)
        // this server, not this.server: a later download may already have replaced it
        server.close()
        reject(newError(`Proxy server for native Squirrel.Mac failed: ${error}`, "ERR_UPDATER_MAC_PROXY_SERVER_FAILED"))
      })

      this.log.debug(`Proxy server for native Squirrel.Mac is starting to listen (${logContext})`)

      server.listen(0, "127.0.0.1", () => {
        this.log.debug(`Proxy server for native Squirrel.Mac is listening (address=${getServerUrl(server)}, ${logContext})`)
        // setFeedURL gives Squirrel a new updater, which has not staged this download. Cleared before "update-downloaded"
        // is dispatched, as its handler may call quitAndInstall().
        this.squirrelDownloadedUpdate = false
        this.nativeUpdater.setFeedURL({
          url: getServerUrl(server),
          headers: {
            "Cache-Control": "no-cache",
            Authorization: `Basic ${authInfo.toString("base64")}`,
          },
        })

        // The update has been downloaded and is ready to be served to Squirrel
        this.dispatchUpdateDownloaded(event)

        // on macOS both "onQuit" and "onNextLaunch" map to the same native behavior: Squirrel stages the update and
        // applies it on relaunch after quit. Only "manual" leaves it unstaged until an explicit quitAndInstall().
        if (this.autoInstallEvent !== "manual") {
          this.nativeUpdater.once("error", reject)
          // This will trigger fetching and installing the file on Squirrel side
          this.nativeUpdater.checkForUpdates()
        } else {
          resolve()
        }
      })
    })
  }

  private handleUpdateDownloaded() {
    if (this.autoRunAppAfterInstall) {
      this.nativeUpdater.quitAndInstall()
    } else {
      this.app.quit()
    }
    this.closeServerIfExists()
  }

  quitAndInstall(options: QuitAndInstallOptions | boolean = {}, legacyIsForceRunAfter?: boolean): void {
    const normalized = this.normalizeQuitAndInstallOptions(options, legacyIsForceRunAfter)
    if (normalized.waitUntilNextLaunch) {
      // no deferred-install state is needed on macOS: Squirrel.Mac already stages the downloaded update natively
      // (ShipIt) and applies it when the app is relaunched after a normal quit, without spawning a killable
      // detached installer process. Quitting the app is the closest equivalent behavior.
      this.log.info("quitAndInstall called with waitUntilNextLaunch: Squirrel.Mac stages updates natively, the staged update is applied on relaunch after quit")
      this.app.quit()
      return
    }
    if (this.squirrelDownloadedUpdate) {
      // update already fetched by Squirrel, it's ready to install
      this.handleUpdateDownloaded()
    } else {
      // Quit and install as soon as Squirrel get the update
      this.nativeUpdater.once("update-downloaded", () => this.handleUpdateDownloaded())

      if (this.autoInstallEvent === "manual") {
        /**
         * In "manual" mode MacUpdater.doDownloadUpdate() would not actually initiate the downloading by electron's
         * autoUpdater, so kick it off now.
         */
        this.nativeUpdater.checkForUpdates()
      }
    }
  }
}
