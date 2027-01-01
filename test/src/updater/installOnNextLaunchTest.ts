import { CancellationToken, hashFile } from "builder-util-runtime"
import type { UpdateInfo, WindowsUpdateInfo } from "builder-util-runtime"
import fs from "fs"
import { mkdir, outputFile, outputJson, pathExists, readJson } from "fs-extra"
import { Lazy } from "lazy-val"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AppImageUpdater, BaseUpdater, DebUpdater, NsisUpdater, type VerifyUpdateFile } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { DownloadedUpdateHelper } from "electron-updater/src/DownloadedUpdateHelper"
import type { DownloadExecutorResult, ResolvedUpdateFileInfo } from "electron-updater/src/types"
import { makeLogger } from "../helpers/updaterTestUtil"

/** A `BaseUpdater` subclass of another package: it picks the file it downloads itself and has no `findUpdateFile` of its own. */
class ThirdPartyUpdater extends BaseUpdater {
  constructor(options: null, app: AppAdapter) {
    super(options, app)
  }

  protected doDownloadUpdate(): Promise<DownloadExecutorResult> {
    return Promise.reject(new Error("these tests do not download"))
  }

  protected doInstall(): boolean {
    return true
  }
}

/** A `BaseUpdater` subclass of another package that downloads the second file of the update info and says so in `findUpdateFile`. */
class ThirdPartyUpdaterWithFileRule extends ThirdPartyUpdater {
  protected findUpdateFile(files: Array<ResolvedUpdateFileInfo>): ResolvedUpdateFileInfo | null | undefined {
    return files[1]
  }
}

/** An app's `NsisUpdater` subclass that downloads the second file of the update info, not the .exe its parent picks, and keeps the parent's `findUpdateFile`. */
class NsisUpdaterDownloadingAnotherFile extends NsisUpdater {
  protected doDownloadUpdate(): Promise<DownloadExecutorResult> {
    return Promise.reject(new Error("these tests do not download"))
  }
}

/** The same `NsisUpdater` subclass that also overrides `findUpdateFile` to return the file it downloads. */
class NsisUpdaterDownloadingAnotherFileWithFileRule extends NsisUpdaterDownloadingAnotherFile {
  protected findUpdateFile(files: Array<ResolvedUpdateFileInfo>): ResolvedUpdateFileInfo | null | undefined {
    return files[1]
  }
}

function makeStubApp(overrides: Partial<AppAdapter> = {}): AppAdapter & { quitCalls: number; emitQuit: (exitCode: number) => void; emitSessionEnd: () => void } {
  let quitHandler: ((exitCode: number) => void) | null = null
  const sessionEndHandlers: Array<() => void> = []
  const app: any = {
    name: "TestApp",
    version: "1.0.0",
    isPackaged: false,
    appUpdateConfigPath: "/tmp/app-update.yml",
    userDataPath: "/tmp",
    baseCachePath: "/tmp",
    quitCalls: 0,
    whenReady: () => Promise.resolve(),
    relaunch: () => {},
    quit: () => {
      app.quitCalls++
    },
    onQuit: (handler: (exitCode: number) => void) => {
      quitHandler = handler
    },
    onSessionEnd: (handler: () => void) => {
      sessionEndHandlers.push(handler)
    },
    emitQuit: (exitCode: number) => quitHandler?.(exitCode),
    emitSessionEnd: () => sessionEndHandlers.forEach(it => it()),
    ...overrides,
  }
  return app
}

function makeUpdateInfo(version: string, sha512: string, fileName = "TestApp-Setup.deb"): UpdateInfo {
  return { version, files: [{ url: fileName, sha512 }], path: fileName, sha512, releaseDate: "" }
}

function makeResolvedFileInfo(sha512: string, fileName = "TestApp-Setup.deb"): ResolvedUpdateFileInfo {
  return {
    url: new URL(`https://example.com/${fileName}`),
    info: { url: fileName, sha512, size: 1024 },
  }
}

async function seedDownloadedUpdate(
  helper: DownloadedUpdateHelper,
  options: { version?: string; fileName?: string; content?: string } = {}
): Promise<{ installerPath: string; sha512: string; fileInfo: ResolvedUpdateFileInfo; updateInfo: UpdateInfo }> {
  const fileName = options.fileName ?? "TestApp-Setup.deb"
  const installerPath = path.join(helper.cacheDirForPendingUpdate, fileName)
  await outputFile(installerPath, options.content ?? "installer binary content")
  const sha512 = await hashFile(installerPath)
  const fileInfo = makeResolvedFileInfo(sha512, fileName)
  const updateInfo = makeUpdateInfo(options.version ?? "1.0.1", sha512, fileName)
  await helper.setDownloadedFile(installerPath, null, updateInfo, fileInfo, fileName, true)
  return { installerPath, sha512, fileInfo, updateInfo }
}

// NSIS web installer: the stub installer plus the app package it installs via --package-file, marked for install on next launch
async function seedDownloadedWebUpdate(
  helper: DownloadedUpdateHelper,
  options: { version?: string } = {}
): Promise<{ installerPath: string; packagePath: string; sha512: string; packageSha512: string; updateInfo: WindowsUpdateInfo }> {
  const version = options.version ?? "1.0.1"
  const fileName = "TestApp-Web-Setup.exe"
  const installerPath = path.join(helper.cacheDirForPendingUpdate, fileName)
  const packagePath = path.join(helper.cacheDirForPendingUpdate, `package-${version}.7z`)
  await outputFile(installerPath, "web installer binary content")
  await outputFile(packagePath, "app package content")
  const sha512 = await hashFile(installerPath)
  const packageSha512 = await hashFile(packagePath)
  const packageInfo = { path: `https://example.com/TestApp-${version}-${process.arch}.nsis.7z`, sha512: packageSha512, size: 1024 }
  const updateInfo: WindowsUpdateInfo = { ...makeUpdateInfo(version, sha512, fileName), packages: { [process.arch]: packageInfo } }
  const fileInfo: ResolvedUpdateFileInfo = { ...makeResolvedFileInfo(sha512, fileName), packageInfo }
  await helper.setDownloadedFile(installerPath, packagePath, updateInfo, fileInfo, fileName, true)
  expect(helper.markInstallOnNextLaunchSync(makeLogger())).toBe(true)
  return { installerPath, packagePath, sha512, packageSha512, updateInfo }
}

// The current user cannot create files in the install folder of the app (the folder of process.execPath), as NsisUpdater.installAccess()
// finds out by trying. Restored by vi.restoreAllMocks().
function denyCreatingFilesInInstallFolder() {
  const openSync = fs.openSync
  vi.spyOn(fs, "openSync").mockImplementation((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (flags === "wx" && path.dirname(String(file)) === path.dirname(process.execPath)) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${String(file)}'`), { code: "EACCES" })
    }
    return openSync(file, flags ?? "r", mode)
  })
}

describe("install on next launch", { concurrent: false }, () => {
  let cacheDir: string
  let helper: DownloadedUpdateHelper
  let log: ReturnType<typeof makeLogger>

  beforeEach(async context => {
    cacheDir = await context.tmpDir.createTempDir()
    log = makeLogger()
    helper = new DownloadedUpdateHelper(cacheDir, log)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe("DownloadedUpdateHelper pending-install marker", () => {
    test("markInstallOnNextLaunchSync persists the marker into update-info.json", async () => {
      await seedDownloadedUpdate(helper)
      expect(helper.markInstallOnNextLaunchSync(log)).toBe(true)

      const persisted = await readJson(path.join(helper.cacheDirForPendingUpdate, "update-info.json"))
      expect(persisted.installOnNextLaunch).toBe(true)
      expect(persisted.fileName).toBe("TestApp-Setup.deb")
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    test("markInstallOnNextLaunchSync fails when nothing was downloaded", () => {
      expect(helper.markInstallOnNextLaunchSync(log)).toBe(false)
      expect(log.warns.some(it => it.includes("no downloaded update info"))).toBe(true)
    })

    test("getPendingInstallInfo returns null without a marker", async () => {
      await seedDownloadedUpdate(helper)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("clearPendingInstallMarker removes the marker but keeps the cached installer", async () => {
      const { installerPath } = await seedDownloadedUpdate(helper)
      helper.markInstallOnNextLaunchSync(log)
      await helper.clearPendingInstallMarker(log)

      expect(await helper.getPendingInstallInfo()).toBeNull()
      expect(await pathExists(installerPath)).toBe(true)
      // the record itself survives, so the update can still be installed on quit
      const persisted = await readJson(path.join(helper.cacheDirForPendingUpdate, "update-info.json"))
      expect(persisted.fileName).toBe("TestApp-Setup.deb")
      expect(persisted.installOnNextLaunch).toBeUndefined()
    })

    test("validateCachedPendingInstall resolves the installer path and rejects a checksum mismatch", async () => {
      const { installerPath, fileInfo } = await seedDownloadedUpdate(helper)
      helper.markInstallOnNextLaunchSync(log)

      expect(await helper.validateCachedPendingInstall(fileInfo)).toBe(installerPath)
      expect(helper.file).toBe(installerPath)

      expect(await helper.validateCachedPendingInstall(makeResolvedFileInfo("different-sha512"))).toBeNull()
    })
  })

  /**
   * Routes the async install path back to `doInstall`, which every assertion in this file spies on. Linux
   * targets install asynchronously so their elevation dialog cannot block the main process, and NSIS waits for
   * the installer to start; what those tests exercise is BaseUpdater's orchestration, and the execution itself
   * is covered by linuxUpdaterUnitTest and nsisUpdaterTest.
   */
  function delegateAsyncInstallToSyncInstall(updater: BaseUpdater): void {
    ;(updater as any).doInstallAsync = (options: unknown) => Promise.resolve((updater as any).doInstall(options))
  }

  describe("BaseUpdater quit handler", () => {
    function createUpdater(app = makeStubApp()) {
      const updater = new DebUpdater(null, app)
      updater.logger = log
      ;(updater as any).downloadedUpdateHelper = helper
      const doInstall = vi.spyOn(updater as any, "doInstall").mockReturnValue(true)
      // Linux targets install through the async path; keep every assertion on the single doInstall spy
      delegateAsyncInstallToSyncInstall(updater)
      ;(updater as any).addQuitHandler()
      return { updater, app, doInstall }
    }

    test("persists the pending-install marker instead of spawning the installer when autoInstallEvent is 'onNextLaunch'", async () => {
      const { updater, app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)
      updater.autoInstallEvent = "onNextLaunch"

      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    test("installs on quit as before with the default autoInstallEvent ('onQuit')", async () => {
      const { app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)

      app.emitQuit(0)

      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("does not install on quit when autoInstallEvent is switched to 'manual' after registration", async () => {
      const { updater, app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)
      updater.autoInstallEvent = "manual"

      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("skips spawning the installer when the OS session is ending", async () => {
      const { app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)

      app.emitSessionEnd()
      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(log.warns.some(it => it.includes("OS session is ending"))).toBe(true)
      // the download stays cached for the next quit
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("persists the pending-install marker on session end when autoInstallEvent is 'onNextLaunch'", async () => {
      const { updater, app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)
      updater.autoInstallEvent = "onNextLaunch"

      app.emitSessionEnd()
      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    test("quitAndInstall with waitUntilNextLaunch persists the marker and quits without installing", async () => {
      const { updater, app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)

      updater.quitAndInstall({ isSilent: true, isForceRunAfter: true, waitUntilNextLaunch: true })
      await new Promise(resolve => setImmediate(resolve))

      expect(doInstall).not.toHaveBeenCalled()
      expect(app.quitCalls).toBe(1)
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    test("installs on quit when autoInstallEvent is switched from 'manual' to 'onQuit' after the download", async () => {
      const app = makeStubApp()
      const updater = new DebUpdater(null, app)
      updater.logger = log
      ;(updater as any).downloadedUpdateHelper = helper
      const doInstall = vi.spyOn(updater as any, "doInstall").mockReturnValue(true)
      updater.autoInstallEvent = "manual"
      // what the end of the download does
      ;(updater as any).addQuitHandler()
      await seedDownloadedUpdate(helper)

      updater.autoInstallEvent = "onQuit"
      app.emitQuit(0)

      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test.each(["onQuit", "onNextLaunch"] as const)("says why nothing is installed when the app quits before the download finished (%s)", autoInstallEvent => {
      const { updater, app, doInstall } = createUpdater()
      updater.autoInstallEvent = autoInstallEvent
      const dispatchError = vi.spyOn(updater as any, "dispatchError")

      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(dispatchError).not.toHaveBeenCalled()
      expect(log.infos).toContain("No update is installed on quit: no update has finished downloading")
    })

    test("registers the quit handler when the download starts", async () => {
      let registered = 0
      const app = makeStubApp({ onQuit: () => registered++ })
      const updater = new DebUpdater(null, app)
      updater.logger = log

      // a download that fails at once, before it could ever end: the handler is registered all the same
      await expect((updater as any).executeDownload({})).rejects.toThrow()

      expect(registered).toBe(1)
    })

    test("does not install an update cached by an earlier launch while the app's verifier still checks it", async () => {
      const { updater, app, doInstall } = createUpdater()
      const { fileInfo, updateInfo } = await seedDownloadedUpdate(helper)
      // as on a new launch: the cached update is only known from disk
      const launchHelper = new DownloadedUpdateHelper(cacheDir, log)
      ;(updater as any).downloadedUpdateHelper = launchHelper
      let enterVerifier: () => void = () => {}
      const isVerifying = new Promise<void>(resolve => (enterVerifier = resolve))
      let finishVerifier: () => void = () => {}
      const verified = new Promise<void>(resolve => (finishVerifier = resolve))
      updater.verifyUpdateFile = async () => {
        enterVerifier()
        await verified
        return { response: "success" }
      }

      const download = (updater as any).executeDownload({
        fileExtension: "deb",
        fileInfo,
        downloadUpdateOptions: {
          updateInfoAndProvider: { info: updateInfo, provider: { feedBaseUrl: new URL("https://example.com/") } },
          cancellationToken: new CancellationToken(),
          requestHeaders: {},
        },
        task: () => Promise.reject(new Error("the cached update must not be downloaded again")),
      })
      await isVerifying
      // the helper already points at the cached installer, which the verifier has not accepted yet
      expect(launchHelper.file).not.toBeNull()
      app.emitQuit(0)

      expect(doInstall).not.toHaveBeenCalled()
      expect(log.infos).toContain("No update is installed on quit: the update has not finished downloading and verifying")

      finishVerifier()
      await download
      app.emitQuit(0)

      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("installs the downloaded update on quit after a later download failed before it touched it", async () => {
      const { updater, app, doInstall } = createUpdater()
      await seedDownloadedUpdate(helper)

      await expect((updater as any).executeDownload({})).rejects.toThrow()
      app.emitQuit(0)

      expect(doInstall).toHaveBeenCalledTimes(1)
    })
  })

  describe("BaseUpdater.installPendingUpdateIfAvailable", () => {
    function createUpdater(latestUpdateInfo: UpdateInfo | null, UpdaterClass: new (options: null, app: AppAdapter) => BaseUpdater = DebUpdater) {
      const app = makeStubApp()
      const updater = new UpdaterClass(null, app)
      updater.logger = log
      updater.forceDevUpdateConfig = true
      // these tests install the marked update themselves: keep the automatic install at launch out of them
      updater.autoInstallEvent = "manual"
      ;(updater as any).downloadedUpdateHelper = helper
      const doInstall = vi.spyOn(updater as any, "doInstall").mockReturnValue(true)
      // Linux targets install through the async path; keep every assertion on the single doInstall spy
      delegateAsyncInstallToSyncInstall(updater)
      const getUpdateInfoAndProvider = vi.spyOn(updater as any, "getUpdateInfoAndProvider")
      if (latestUpdateInfo == null) {
        getUpdateInfoAndProvider.mockRejectedValue(new Error("network must not be hit"))
      } else {
        getUpdateInfoAndProvider.mockResolvedValue({
          info: latestUpdateInfo,
          provider: {
            // like Provider.resolveFiles: the file entry as is, and web-installer updates carry the package of the current arch (undefined otherwise)
            resolveFiles: (info: UpdateInfo) =>
              info.files.map(it => ({ url: new URL(`https://example.com/${it.url}`), info: it, packageInfo: (info as WindowsUpdateInfo).packages?.[process.arch] })),
          },
        })
      }
      return { updater, app, doInstall, getUpdateInfoAndProvider }
    }

    test("resolves false without a network request when no pending install is marked", async () => {
      const { updater, doInstall, getUpdateInfoAndProvider } = createUpdater(null)
      await seedDownloadedUpdate(helper)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
    })

    test("installs a validated pending update and quits", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      await new Promise(resolve => setImmediate(resolve))

      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(doInstall).toHaveBeenCalledWith(expect.objectContaining({ isSilent: true, isForceRunAfter: true }))
      expect(app.quitCalls).toBe(1)
      // marker is cleared before the installer is spawned (loop guard for silently failing installs)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("clears the pending state and does not install when the latest version is not newer (loop guard)", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.0" })
      const { updater, doInstall } = createUpdater(makeUpdateInfo("1.0.0", seeded.sha512))
      helper.markInstallOnNextLaunchSync(log)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("clears the pending state and does not install when the cached file no longer matches the latest update info", async () => {
      await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(makeUpdateInfo("1.0.2", "sha512-of-a-newer-file"))
      helper.markInstallOnNextLaunchSync(log)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("does not install when the cached installer content was tampered with", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)
      await outputFile(seeded.installerPath, "tampered content")

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
    })

    test("does not install when the launch-time signature re-verification fails", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "failure", message: "invalid signature" })
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(errors.some(it => it.message.includes("not signed"))).toBe(true)
    })

    test("the launch-time signature re-verification gets the latest update info the cached installer was matched against", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      const { updater, doInstall, getUpdateInfoAndProvider } = createUpdater(seeded.updateInfo, NsisUpdater)
      helper.markInstallOnNextLaunchSync(log)
      // what getUpdateInfoAndProvider records for a manifest a trusted key verified
      const latest = { ...(await (updater as any).getUpdateInfoAndProvider()), manifestSignatureVerified: true }
      getUpdateInfoAndProvider.mockResolvedValue(latest)
      const verifyOnLaunch = vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(verifyOnLaunch).toHaveBeenCalledTimes(1)
      expect(verifyOnLaunch.mock.calls[0][1]).toBe(latest)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("fails closed when the launch-time signature verifier returns a malformed result", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)
      // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
      vi.spyOn(updater, "verifyInstallerSignatureOnLaunch").mockResolvedValue(null)
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(errors.some(it => it.message.includes("unknown error"))).toBe(true)
    })

    test("clears the pending update and reports the error when the launch-time signature re-verification throws", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      helper.markInstallOnNextLaunchSync(log)
      // a packaged app whose update config file is missing, without autoUpdater.publisherName
      ;(app as any).isPackaged = true
      updater.updateConfigPath = "/nonexistent/dir/app-update.yml"
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(errors).toEqual([expect.objectContaining({ code: "ERR_UPDATER_NO_PUBLISHER_NAME" })])
      expect(await helper.getPendingInstallInfo()).toBeNull()
      expect(await pathExists(seeded.installerPath)).toBe(false)
    })

    test("does not install when verifyUpdateFile rejects the pending installer", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const latestInfo = { ...seeded.updateInfo, releaseNotes: "Revised after download" }
      const { updater, doInstall } = createUpdater(latestInfo)
      helper.markInstallOnNextLaunchSync(log)
      const verifyUpdateFile = vi.fn(async () => ({ response: "failure" as const, message: "pending installer rejected" }))
      updater.verifyUpdateFile = verifyUpdateFile
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      // the installer is re-verified at its real path — it has been sitting in the cache since a previous launch
      expect(verifyUpdateFile).toHaveBeenCalledWith({
        updateFilePath: seeded.installerPath,
        originalUpdateFileName: path.basename(seeded.installerPath),
        updateInfo: latestInfo,
      })
      expect(errors.some(it => it.message.includes("pending installer rejected"))).toBe(true)
      expect((errors.find(it => it.message.includes("pending installer rejected")) as any)?.code).toBe("ERR_UPDATER_INVALID_UPDATE_FILE")
    })

    test("fails closed when verifyUpdateFile returns a malformed result on launch", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)
      // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
      updater.verifyUpdateFile = vi.fn(async () => null)
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(errors.some(it => it.message.includes("unknown error"))).toBe(true)
    })

    test("installs when verifyUpdateFile accepts the pending installer with non-cloneable provider metadata", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const latestInfo = { ...seeded.updateInfo, getReleaseUrl: () => "https://example.com/releases/1.0.1" }
      const { updater, doInstall } = createUpdater(latestInfo)
      helper.markInstallOnNextLaunchSync(log)
      const verifyUpdateFile = vi.fn<VerifyUpdateFile>(async () => ({ response: "success" as const }))
      updater.verifyUpdateFile = verifyUpdateFile

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(verifyUpdateFile).toHaveBeenCalledTimes(1)
      expect(verifyUpdateFile.mock.calls[0][0].updateInfo).toBe(latestInfo)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("automatic startup path installs a validated per-user pending update on a supporting target (NSIS)", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      helper.markInstallOnNextLaunchSync(log)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect((updater as any).installPendingUpdate(true)).resolves.toBe(true)
      await new Promise(resolve => setImmediate(resolve))

      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(app.quitCalls).toBe(1)
    })

    /** The update info of a per-machine build: its file entry sets `isAdminRightsRequired`. */
    function perMachineUpdateInfo(updateInfo: UpdateInfo): UpdateInfo {
      return { ...updateInfo, files: updateInfo.files.map(it => ({ ...it, isAdminRightsRequired: true })) }
    }

    test("automatic startup path skips per-machine installs but explicit call installs them", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      const latestUpdateInfo = perMachineUpdateInfo(seeded.updateInfo)
      const { updater, doInstall } = createUpdater(latestUpdateInfo, NsisUpdater)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      // simulate a per-machine install record
      await helper.setDownloadedFile(
        seeded.installerPath,
        null,
        latestUpdateInfo,
        { ...seeded.fileInfo, info: { ...seeded.fileInfo.info, isAdminRightsRequired: true } },
        "TestApp-Setup.exe",
        true
      )
      helper.markInstallOnNextLaunchSync(log)

      await expect((updater as any).installPendingUpdate(true)).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(log.infos.some(it => it.includes("per-machine"))).toBe(true)
      // marker stays so an explicit call can still install it
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true, isAdminRightsRequired: true })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(doInstall).toHaveBeenCalledWith(expect.objectContaining({ isAdminRightsRequired: true }))
    })

    test("takes isAdminRightsRequired from the latest update info when the pending cache says the install is per-user", async () => {
      // the pending cache records a per-user install, the latest update info a per-machine one
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      helper.markInstallOnNextLaunchSync(log)
      expect(await helper.getPendingInstallInfo()).toMatchObject({ isAdminRightsRequired: false })
      helper = new DownloadedUpdateHelper(cacheDir, log)
      const { updater, doInstall } = createUpdater(perMachineUpdateInfo(seeded.updateInfo), NsisUpdater)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect((updater as any).installPendingUpdate(true)).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(doInstall).toHaveBeenCalledWith(expect.objectContaining({ isAdminRightsRequired: true }))
    })

    test("the automatic install at launch skips an update the pending cache marks per-machine without requesting the update info", async () => {
      await seedDownloadedUpdate(helper, { version: "1.0.1" })
      helper.markInstallOnNextLaunchSync(log)
      const infoFile = path.join(helper.cacheDirForPendingUpdate, "update-info.json")
      await outputJson(infoFile, { ...(await readJson(infoFile)), isAdminRightsRequired: true })
      // without update info, a request for it fails the install
      const { updater, doInstall, getUpdateInfoAndProvider } = createUpdater(null, NsisUpdater)

      await expect((updater as any).installPendingUpdate(true)).resolves.toBe(false)
      expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
      // the marker stays, so that installPendingUpdateIfAvailable() can still install it
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    test("takes isAdminRightsRequired from the latest update info when the pending cache says the install is per-machine", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-Setup.exe" })
      helper.markInstallOnNextLaunchSync(log)
      // the pending cache is edited to ask for elevate.exe, which the latest update info does not
      const infoFile = path.join(helper.cacheDirForPendingUpdate, "update-info.json")
      await outputJson(infoFile, { ...(await readJson(infoFile)), isAdminRightsRequired: true })
      helper = new DownloadedUpdateHelper(cacheDir, log)
      const { updater, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(doInstall).toHaveBeenCalledWith(expect.objectContaining({ isAdminRightsRequired: false }))
    })

    test("the pending cache cannot choose another file of the latest update info than the one the target installs", async () => {
      // the pending cache holds the AppImage of the update, which a deb install would not download
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp.AppImage" })
      helper.markInstallOnNextLaunchSync(log)
      const latestUpdateInfo: UpdateInfo = { ...seeded.updateInfo, files: [{ url: "TestApp-Setup.deb", sha512: "sha512-of-the-deb" }, ...seeded.updateInfo.files] }
      const { updater, doInstall } = createUpdater(latestUpdateInfo, DebUpdater)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    // the update file of the latest update info, cached by an earlier launch under a name that a download of it does not give it
    test.for([
      { updater: "NsisUpdater", UpdaterClass: NsisUpdater, updateFileName: "TestApp Setup 2.0.0.exe", cachedFileName: "TestApp Setup 2.0.0.exe." },
      { updater: "NsisUpdater", UpdaterClass: NsisUpdater, updateFileName: "TestApp Setup 2.0.0.exe", cachedFileName: "TestApp Setup 2.0.0exe" },
      { updater: "NsisUpdater", UpdaterClass: NsisUpdater, updateFileName: "TestApp Setup 2.0.0.exe", cachedFileName: "TestApp-2.0.0" },
      { updater: "NsisUpdater", UpdaterClass: NsisUpdater, updateFileName: "TestApp Setup 2.0.0.exe", cachedFileName: "TestApp Setup 1.9.0.exe" },
      { updater: "AppImageUpdater", UpdaterClass: AppImageUpdater, updateFileName: "TestApp-2.0.0.AppImage", cachedFileName: "TestApp-2.0.0" },
      { updater: "AppImageUpdater", UpdaterClass: AppImageUpdater, updateFileName: "TestApp-2.0.0.AppImage", cachedFileName: "Other-2.0.0.AppImage" },
      { updater: "DebUpdater", UpdaterClass: DebUpdater, updateFileName: "TestApp-2.0.0.deb", cachedFileName: "TestApp-2.0.0" },
    ])("$updater does not install a pending update cached as $cachedFileName, and clears the pending directory", async ({ UpdaterClass, updateFileName, cachedFileName }) => {
      const seeded = await seedDownloadedUpdate(helper, { version: "2.0.0", fileName: cachedFileName })
      helper.markInstallOnNextLaunchSync(log)
      const { updater, doInstall } = createUpdater(makeUpdateInfo("2.0.0", seeded.sha512, updateFileName), UpdaterClass)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await pathExists(seeded.installerPath)).toBe(false)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    // a private GitHub release, whose files are downloaded from API URLs that end with the asset id
    test("NsisUpdater does not install a pending update cached under the asset id that ends the URL of its file, and clears the pending directory", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "2.0.0", fileName: "12345" })
      helper.markInstallOnNextLaunchSync(log)
      const latestUpdateInfo = makeUpdateInfo("2.0.0", seeded.sha512, "TestApp-Setup-2.0.0.exe")
      const { updater, doInstall, getUpdateInfoAndProvider } = createUpdater(latestUpdateInfo, NsisUpdater)
      getUpdateInfoAndProvider.mockResolvedValue({
        info: latestUpdateInfo,
        provider: { resolveFiles: (info: UpdateInfo) => info.files.map(it => ({ url: new URL("https://api.github.com/repos/owner/repo/releases/assets/12345"), info: it })) },
      })
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await pathExists(seeded.installerPath)).toBe(false)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    // each subclass downloaded the second file of the update info, not the .exe listed first
    async function seedSecondFilePending(): Promise<UpdateInfo> {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1", fileName: "TestApp-1.0.1.zip" })
      helper.markInstallOnNextLaunchSync(log)
      return { ...seeded.updateInfo, files: [{ url: "TestApp-Setup-1.0.1.exe", sha512: "sha512-of-the-exe" }, ...seeded.updateInfo.files] }
    }

    test("a BaseUpdater subclass without a findUpdateFile of its own does not install a pending file other than the first one, and clears the marker", async () => {
      const { updater, doInstall } = createUpdater(await seedSecondFilePending(), ThirdPartyUpdater)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("a BaseUpdater subclass whose findUpdateFile returns the file it downloads installs the pending update", async () => {
      const { updater, doInstall } = createUpdater(await seedSecondFilePending(), ThirdPartyUpdaterWithFileRule)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("an NsisUpdater subclass that only overrides doDownloadUpdate does not install a pending file its inherited findUpdateFile does not pick, and clears the marker", async () => {
      const { updater, doInstall } = createUpdater(await seedSecondFilePending(), NsisUpdaterDownloadingAnotherFile)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("an NsisUpdater subclass that also overrides findUpdateFile to return the file it downloads installs the pending update", async () => {
      const { updater, doInstall } = createUpdater(await seedSecondFilePending(), NsisUpdaterDownloadingAnotherFileWithFileRule)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("automatic startup path skips targets that install via an elevating package manager (deb) but explicit call installs them", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo, DebUpdater)
      helper.markInstallOnNextLaunchSync(log)

      await expect((updater as any).installPendingUpdate(true)).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(log.infos.some(it => it.includes("installPendingUpdateIfAvailable"))).toBe(true)
      // marker stays so an explicit call can still install it
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("installs a pending downgrade on the deferred path when allowDowngrade is enabled", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "0.9.0" })
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo)
      updater.allowDowngrade = true
      helper.markInstallOnNextLaunchSync(log)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      await new Promise(resolve => setImmediate(resolve))

      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(app.quitCalls).toBe(1)
    })

    test("clears a pending downgrade without installing when allowDowngrade is disabled (default)", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "0.9.0" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("returns the install state to idle so a later install is not wedged when the launch-time install fails", async () => {
      const seeded = await seedDownloadedUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo)
      helper.markInstallOnNextLaunchSync(log)
      updater.on("error", () => {})
      // a throwing install (e.g. AppImage's sync unlink+mv on a read-only mount)
      doInstall.mockImplementationOnce(() => {
        throw new Error("mv: read-only file system")
      })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      // marker was cleared before the (failed) spawn and the flag must not stay latched
      expect(await helper.getPendingInstallInfo()).toBeNull()
      expect((updater as any).installState).toEqual({ kind: "idle" })

      // not wedged: a subsequent install of the still-cached update runs to completion
      helper.markInstallOnNextLaunchSync(log)
      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(2)
    })

    test("passes the re-verified web-installer package to the installer via --package-file", async () => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      // next launch: a fresh helper knows the package only from the persisted update-info.json, not from the download
      helper = new DownloadedUpdateHelper(cacheDir, log)
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      updater.disableWebInstaller = false
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      const verifyUpdateFile = vi.fn(async () => ({ response: "success" as const }))
      updater.verifyUpdateFile = verifyUpdateFile
      // run the real NsisUpdater.doInstall, only the installer spawn is stubbed
      doInstall.mockRestore()
      const spawnLog = vi.spyOn(updater as any, "spawnLog").mockResolvedValue(true)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      await new Promise(resolve => setImmediate(resolve))

      // the verifier gets the same package that the installer is given
      expect(verifyUpdateFile).toHaveBeenCalledWith({
        updateFilePath: seeded.installerPath,
        originalUpdateFileName: path.basename(seeded.installerPath),
        updateInfo: seeded.updateInfo,
        packageFilePath: seeded.packagePath,
      })
      expect(spawnLog).toHaveBeenCalledTimes(1)
      expect(spawnLog).toHaveBeenCalledWith(seeded.installerPath, expect.arrayContaining([`--package-file=${seeded.packagePath}`]))
      expect(app.quitCalls).toBe(1)
    })

    // see nsisUpdaterInstallAccessTest for the install on quit and quitAndInstall
    for (const allowAdministratorPrompt of [false, true]) {
      test(`NsisUpdater ${allowAdministratorPrompt ? "starts" : "does not start"} the installer of a pending update that needs an administrator with allowAdministratorPrompt ${allowAdministratorPrompt}`, async () => {
        const seeded = await seedDownloadedUpdate(helper, { fileName: "TestApp-Setup-1.0.1.exe" })
        expect(helper.markInstallOnNextLaunchSync(log)).toBe(true)
        const { updater, app, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
        vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
        // run the real NsisUpdater.doInstall, only the installer spawn is stubbed
        doInstall.mockRestore()
        const spawnLog = vi.spyOn(updater as any, "spawnLog").mockResolvedValue(true)
        const errors: Error[] = []
        updater.on("error", error => errors.push(error))
        denyCreatingFilesInInstallFolder()
        ;(updater as NsisUpdater).allowAdministratorPrompt = allowAdministratorPrompt

        await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(allowAdministratorPrompt)
        await new Promise(resolve => setImmediate(resolve))

        if (allowAdministratorPrompt) {
          expect(errors).toEqual([])
          expect(spawnLog).toHaveBeenCalledWith(seeded.installerPath, expect.arrayContaining(["--updated"]))
          expect(app.quitCalls).toBe(1)
        } else {
          expect(errors).toEqual([expect.objectContaining({ code: "ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR" })])
          expect(spawnLog).not.toHaveBeenCalled()
          expect(app.quitCalls).toBe(0)
        }
      })
    }

    test("does not install a pending web-installer update whose package verifyUpdateFile rejects", async () => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      helper = new DownloadedUpdateHelper(cacheDir, log)
      const { updater, app, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      updater.disableWebInstaller = false
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      updater.verifyUpdateFile = async ({ packageFilePath }) =>
        packageFilePath == null ? { response: "success" } : { response: "failure", message: `package rejected: ${path.basename(packageFilePath)}` }
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(app.quitCalls).toBe(0)
      expect(errors).toEqual([expect.objectContaining({ code: "ERR_UPDATER_INVALID_UPDATE_FILE", message: expect.stringContaining("package rejected: package-1.0.1.7z") })])
      // the pending cache is cleaned, so the update must be downloaded again
      expect(await pathExists(seeded.installerPath)).toBe(false)
      expect(await pathExists(seeded.packagePath)).toBe(false)
    })

    test("does not install a pending web-installer update when web installers are disabled", async () => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      const errors: Error[] = []
      updater.on("error", error => errors.push(error))
      // default: no nsis-web package-type marker under vitest (process.resourcesPath is undefined)
      expect(updater.disableWebInstaller).toBe(true)

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(errors).toEqual([
        expect.objectContaining({
          code: "ERR_UPDATER_WEB_INSTALLER_DISABLED",
          message:
            "Unable to install pending update 1.0.1. Web Installers are disabled. Set autoUpdater.disableWebInstaller to false to allow web-installer updates. " +
            "See https://www.electron.build/docs/migration/v27-runtime-changes#disablewebinstaller-defaults-to-true",
        }),
      ])
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    test("does not install a pending web-installer update whose package no longer matches its checksum", async () => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      const { updater, doInstall } = createUpdater(seeded.updateInfo, NsisUpdater)
      updater.disableWebInstaller = false
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      await outputFile(seeded.packagePath, "different package content")

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(false)
      expect(doInstall).not.toHaveBeenCalled()
      expect(log.warns.some(it => it.includes("web installer package"))).toBe(true)
      // the pending cache is cleaned, so the update must be downloaded again
      expect(await pathExists(seeded.installerPath)).toBe(false)
      expect(await pathExists(seeded.packagePath)).toBe(false)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })
  })

  // The automatic install at launch: once the app is ready, the updater installs an update that a previous launch marked for it.
  describe("BaseUpdater install at launch", () => {
    // a new launch of a per-user NSIS app, packaged unless `appOverrides` says otherwise: the marked update is only known from disk
    async function launchNsisUpdater(context: { tmpDir: import("temp-file").TmpDir }, latestUpdateInfo: UpdateInfo, appOverrides: Partial<AppAdapter> = {}) {
      const configDir = await context.tmpDir.createTempDir()
      const appUpdateConfigPath = path.join(configDir, "app-update.yml")
      // quoted: a temp dir name can be all digits, which YAML would read as a number
      await outputFile(appUpdateConfigPath, `provider: generic\nurl: https://example.com\nupdaterCacheDirName: ${JSON.stringify(path.basename(cacheDir))}\n`)
      let ready!: () => void
      const whenReady = new Promise<void>(resolve => (ready = resolve))
      const app = makeStubApp({ isPackaged: true, appUpdateConfigPath, baseCachePath: path.dirname(cacheDir), whenReady: () => whenReady, ...appOverrides })
      // built before the app is ready, as `autoUpdater.logger = log` at the top of the main script does
      const updater = new NsisUpdater(null, app)
      updater.logger = log
      const doInstall = vi.spyOn(updater as any, "doInstall").mockReturnValue(true)
      delegateAsyncInstallToSyncInstall(updater)
      const getUpdateInfoAndProvider = vi.spyOn(updater as any, "getUpdateInfoAndProvider").mockResolvedValue({
        info: latestUpdateInfo,
        provider: { resolveFiles: (info: UpdateInfo) => info.files.map(it => makeResolvedFileInfo(it.sha512, it.url)) },
      })
      vi.spyOn(updater as any, "verifyInstallerSignatureOnLaunch").mockResolvedValue({ response: "success" })
      // the signature check right before the install
      vi.spyOn(updater as any, "verifySignature").mockResolvedValue({ response: "success" })
      return { updater, app, ready, whenReady, doInstall, getUpdateInfoAndProvider }
    }

    // the update the last launch downloaded, marked by its quitAndInstall({ waitUntilNextLaunch: true })
    async function markWithQuitAndInstall(): Promise<UpdateInfo> {
      const { updateInfo } = await seedDownloadedUpdate(helper, { fileName: "TestApp-Setup-1.0.1.exe" })
      const lastLaunch = new NsisUpdater(null, makeStubApp())
      lastLaunch.logger = log
      ;(lastLaunch as any).downloadedUpdateHelper = helper
      lastLaunch.quitAndInstall({ isSilent: true, isForceRunAfter: true, waitUntilNextLaunch: true })
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
      return updateInfo
    }

    test("installs the update that quitAndInstall({ waitUntilNextLaunch: true }) marked, with the default autoInstallEvent ('onQuit')", async context => {
      const updateInfo = await markWithQuitAndInstall()
      const { updater, app, ready, doInstall } = await launchNsisUpdater(context, updateInfo)
      expect(updater.autoInstallEvent).toBe("onQuit")

      ready()
      await vi.waitFor(() => expect(doInstall).toHaveBeenCalledTimes(1))
      await new Promise(resolve => setImmediate(resolve))

      expect(doInstall).toHaveBeenCalledWith(expect.objectContaining({ isSilent: true, isForceRunAfter: true }))
      expect(app.quitCalls).toBe(1)
      expect(await helper.getPendingInstallInfo()).toBeNull()
    })

    for (const allowAdministratorPrompt of [false, true]) {
      test(`${allowAdministratorPrompt ? "starts" : "does not start"} the installer of a marked update that needs an administrator with allowAdministratorPrompt ${allowAdministratorPrompt}`, async context => {
        const updateInfo = await markWithQuitAndInstall()
        const { updater, app, ready, doInstall } = await launchNsisUpdater(context, updateInfo)
        // run the real NsisUpdater.doInstall, only the installer spawn is stubbed
        doInstall.mockRestore()
        const startInstaller = vi.spyOn(updater as any, "startInstaller")
        const spawnLog = vi.spyOn(updater as any, "spawnLog").mockResolvedValue(true)
        const errors: Error[] = []
        updater.on("error", error => errors.push(error))
        denyCreatingFilesInInstallFolder()
        updater.allowAdministratorPrompt = allowAdministratorPrompt

        ready()
        await vi.waitFor(() => expect(startInstaller).toHaveBeenCalledTimes(1))
        await new Promise(resolve => setImmediate(resolve))
        await new Promise(resolve => setImmediate(resolve))

        if (allowAdministratorPrompt) {
          expect(errors).toEqual([])
          expect(spawnLog).toHaveBeenCalledTimes(1)
          expect(app.quitCalls).toBe(1)
        } else {
          expect(errors).toEqual([expect.objectContaining({ code: "ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR" })])
          expect(spawnLog).not.toHaveBeenCalled()
          expect(app.quitCalls).toBe(0)
        }
      })
    }

    test("applies what the app configures in its own ready handler, registered after the updater was built", async context => {
      const updateInfo = await markWithQuitAndInstall()
      const { updater, ready, whenReady, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater(context, updateInfo)
      // the request headers when the latest update info was fetched: the install resolves its files right after
      let headersOfUpdateCheck: unknown = null
      getUpdateInfoAndProvider.mockResolvedValue({
        info: updateInfo,
        provider: {
          resolveFiles: (info: UpdateInfo) => {
            headersOfUpdateCheck = updater.requestHeaders
            return info.files.map(it => makeResolvedFileInfo(it.sha512, it.url))
          },
        },
      })
      // what app.whenReady().then(() => { ... }) in the main script does
      void whenReady.then(() => {
        updater.autoInstallEvent = "onNextLaunch"
        updater.addAuthHeader("Bearer token")
      })

      ready()
      await vi.waitFor(() => expect(doInstall).toHaveBeenCalledTimes(1))

      expect(headersOfUpdateCheck).toEqual({ authorization: "Bearer token" })
    })

    test("leaves a marked update to installPendingUpdateIfAvailable() when the app sets autoInstallEvent to 'manual' in its ready handler", async context => {
      const updateInfo = await markWithQuitAndInstall()
      const { updater, ready, whenReady, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater(context, updateInfo)
      // a ready handler chained after another one: app.whenReady().then(createWindow).then(() => { ... })
      void whenReady
        .then(() => undefined)
        .then(() => {
          updater.autoInstallEvent = "manual"
        })

      ready()
      // time for the launch to install the marked update, were it to
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })

      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })

    test("installs the marked update once when the app installs it itself in its ready handler as well", async context => {
      const updateInfo = await markWithQuitAndInstall()
      const { updater, ready, whenReady, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater(context, updateInfo)
      // the update check of the app's install is held, so that the install at launch starts while the app's install runs
      let finishUpdateCheck!: () => void
      const isUpdateCheckFinished = new Promise<void>(resolve => (finishUpdateCheck = resolve))
      getUpdateInfoAndProvider.mockReturnValue(
        isUpdateCheckFinished.then(() => ({ info: updateInfo, provider: { resolveFiles: (info: UpdateInfo) => info.files.map(it => makeResolvedFileInfo(it.sha512, it.url)) } }))
      )
      const getPendingInstallInfo = vi.spyOn(DownloadedUpdateHelper.prototype, "getPendingInstallInfo")
      let isInstalledByApp!: Promise<boolean>
      // the documented `await autoUpdater.installPendingUpdateIfAvailable()` before the app opens its first window
      void whenReady.then(() => {
        isInstalledByApp = updater.installPendingUpdateIfAvailable()
      })

      ready()
      await vi.waitFor(() => expect(getUpdateInfoAndProvider).toHaveBeenCalledTimes(1))
      // time for the launch to look for the marked update and check for it too, were it not waiting for the app's install
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(getUpdateInfoAndProvider).toHaveBeenCalledTimes(1)

      finishUpdateCheck()
      await expect(isInstalledByApp).resolves.toBe(true)
      // then the launch finds the marker cleared
      await vi.waitFor(() => expect(getPendingInstallInfo).toHaveBeenCalledTimes(2))
      await expect(getPendingInstallInfo.mock.results[1].value).resolves.toBeNull()

      expect(getUpdateInfoAndProvider).toHaveBeenCalledTimes(1)
      expect(doInstall).toHaveBeenCalledTimes(1)
      expect(log.warns).toEqual([])
    })

    test("does nothing at launch when no update is marked: no update check, no log, and the updater cache directory is not fixed yet", async context => {
      const { updateInfo } = await seedDownloadedUpdate(helper, { fileName: "TestApp-Setup-1.0.1.exe" })
      const getPendingInstallInfo = vi.spyOn(DownloadedUpdateHelper.prototype, "getPendingInstallInfo")
      const { updater, ready, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater(context, updateInfo)

      ready()
      await vi.waitFor(() => expect(getPendingInstallInfo).toHaveBeenCalledTimes(1))
      await expect(getPendingInstallInfo.mock.results[0].value).resolves.toBeNull()
      await new Promise(resolve => setImmediate(resolve))

      expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
      expect((updater as any).downloadedUpdateHelper).toBeNull()
      expect(log.infos).toEqual([])
      expect(log.warns).toEqual([])
    })

    test("an unpackaged app without forceDevUpdateConfig neither looks for nor installs a marked update at launch", async ({ tmpDir }) => {
      const updateInfo = await markWithQuitAndInstall()
      const getPendingInstallInfo = vi.spyOn(DownloadedUpdateHelper.prototype, "getPendingInstallInfo")
      const { ready, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater({ tmpDir }, updateInfo, { isPackaged: false })

      ready()
      // time for the launch to install the marked update, were it to
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(getPendingInstallInfo).not.toHaveBeenCalled()
      expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
      getPendingInstallInfo.mockRestore()
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true })
    })

    // without a readable app-update.yml the updater cache directory, and so the marker, cannot be found
    test.for(["is missing", "is a directory", "fails to load with a rejection that is not an Error"])(
      "does not install at launch, and does not fail, when app-update.yml %s",
      async (kind, { tmpDir }) => {
        const updateInfo = await markWithQuitAndInstall()
        const appUpdateConfigPath = path.join(await tmpDir.getTempDir({ prefix: "launch-config" }), "app-update.yml")
        if (kind === "is a directory") {
          await mkdir(appUpdateConfigPath, { recursive: true })
        }
        const { updater, ready, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater({ tmpDir }, updateInfo, { appUpdateConfigPath })
        if (kind === "fails to load with a rejection that is not an Error") {
          vi.spyOn(updater as any, "loadUpdateConfig").mockRejectedValue(undefined)
          // NsisUpdater's web package cleanup at ready reads app-update.yml too; this test is about the install at launch
          vi.spyOn(updater as any, "removeInstalledWebPackage").mockResolvedValue(undefined)
        }
        const onUnhandledRejection = vi.fn()
        process.on("unhandledRejection", onUnhandledRejection)
        try {
          ready()
          // time for the launch to install the marked update, were it to
          await new Promise(resolve => setTimeout(resolve, 100))
        } finally {
          process.off("unhandledRejection", onUnhandledRejection)
        }

        expect(onUnhandledRejection).not.toHaveBeenCalled()
        expect(getUpdateInfoAndProvider).not.toHaveBeenCalled()
        expect(doInstall).not.toHaveBeenCalled()
        await expect((updater as any).installPendingUpdateOnLaunch()).resolves.toBe(false)
      }
    )

    test("an install at launch that rejects with a value that is not an Error does not fail, and the app can install the update itself", async ({ tmpDir }) => {
      const updateInfo = await markWithQuitAndInstall()
      const { updater, ready, doInstall, getUpdateInfoAndProvider } = await launchNsisUpdater({ tmpDir }, updateInfo)
      // the update check of the install at launch fails with a value that has no `message`
      getUpdateInfoAndProvider.mockRejectedValueOnce(undefined)
      const onUnhandledRejection = vi.fn()
      process.on("unhandledRejection", onUnhandledRejection)
      try {
        ready()
        await vi.waitFor(() => expect(getUpdateInfoAndProvider).toHaveBeenCalledTimes(1))
        await new Promise(resolve => setTimeout(resolve, 50))
      } finally {
        process.off("unhandledRejection", onUnhandledRejection)
      }

      expect(onUnhandledRejection).not.toHaveBeenCalled()
      expect(doInstall).not.toHaveBeenCalled()
      await expect(updater.installPendingUpdateIfAvailable()).resolves.toBe(true)
      expect(doInstall).toHaveBeenCalledTimes(1)
    })
  })

  // The web installer installs its own copy of the --package-file, so the package left in the pending directory is removed once
  // the app runs the version of that update, at startup (app ready).
  describe("NsisUpdater removes the web package of an installed update", () => {
    async function createPackagedNsisUpdater(version: string, context: { tmpDir: import("temp-file").TmpDir }) {
      const configDir = await context.tmpDir.createTempDir()
      const appUpdateConfigPath = path.join(configDir, "app-update.yml")
      // quoted: a temp dir name can be all digits, which YAML would read as a number
      await outputFile(appUpdateConfigPath, `provider: generic\nurl: https://example.com\nupdaterCacheDirName: ${JSON.stringify(path.basename(cacheDir))}\n`)
      let ready!: () => void
      const whenReady = new Promise<void>(resolve => (ready = resolve))
      const app = makeStubApp({ version, isPackaged: true, appUpdateConfigPath, baseCachePath: path.dirname(cacheDir), whenReady: () => whenReady })
      const updater = new NsisUpdater(null, app)
      updater.logger = log
      // the seeded update is marked for install on next launch: keep the automatic install at launch out of these tests
      updater.autoInstallEvent = "manual"
      return { updater, ready }
    }

    test("removes the package at startup once the app runs the version of the update", async context => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      const { ready } = await createPackagedNsisUpdater("1.0.1", context)
      // nothing happens before the app is ready
      expect(await pathExists(seeded.packagePath)).toBe(true)

      ready()
      await vi.waitFor(async () => expect(await pathExists(seeded.packagePath)).toBe(false))
      expect(await pathExists(seeded.installerPath)).toBe(true)
      expect(await readJson(path.join(helper.cacheDirForPendingUpdate, "update-info.json"))).toMatchObject({ version: "1.0.1" })
      expect(log.warns).toEqual([])
    })

    test("keeps the package of an update that is not installed yet, so it can be installed or retried", async context => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      const { updater, ready } = await createPackagedNsisUpdater("1.0.0", context)
      ready()
      await (updater as any).removeInstalledWebPackage()

      expect(await pathExists(seeded.packagePath)).toBe(true)
      expect(await helper.getPendingInstallInfo()).toMatchObject({ installOnNextLaunch: true, version: "1.0.1" })
    })

    test("does not fix the updater cache directory before the app sets updateConfigPath", async context => {
      await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      const { updater, ready } = await createPackagedNsisUpdater("1.0.1", context)
      ready()
      await (updater as any).removeInstalledWebPackage()

      expect((updater as any).downloadedUpdateHelper).toBeNull()
    })

    test("settles and keeps the package when loading the update config rejects with a non-Error value", async context => {
      const seeded = await seedDownloadedWebUpdate(helper, { version: "1.0.1" })
      // the app is never ready here, so only the call below runs the cleanup
      const { updater } = await createPackagedNsisUpdater("1.0.1", context)
      updater.configOnDisk = new Lazy<any>(() => Promise.reject(undefined))

      await expect((updater as any).removeInstalledWebPackage()).resolves.toBeUndefined()
      expect(await pathExists(seeded.packagePath)).toBe(true)
    })
  })
})
