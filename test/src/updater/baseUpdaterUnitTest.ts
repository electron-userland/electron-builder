import * as path from "path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CancellationToken } from "electron-updater"
import { AppImageUpdater, DebUpdater, NsisUpdater, PacmanUpdater, RpmUpdater, type BaseUpdater, type VerifyUpdateFile } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import type { InstallOptions } from "electron-updater/src/BaseUpdater"
import { DownloadedUpdateHelper } from "electron-updater/src/DownloadedUpdateHelper"
import type { DownloadExecutorTask } from "electron-updater/src/AppUpdater"
import { outputFile, pathExists, readFile, stat } from "fs-extra"
import { createVerifyUpdateFileMock, expectVerifyUpdateFileFailure, makeLogger } from "../helpers/updaterTestUtil.js"
import { CancellationError, hashFile, type UpdateInfo } from "builder-util-runtime"

const stubApp: AppAdapter = {
  name: "TestApp",
  version: "1.0.0",
  isPackaged: false,
  appUpdateConfigPath: "/tmp/app-update.yml",
  userDataPath: "/tmp",
  baseCachePath: "/tmp",
  whenReady: () => Promise.resolve(),
  relaunch: () => {},
  quit: () => {},
  onQuit: () => {},
}

const installOpts: InstallOptions = { isSilent: false, isForceRunAfter: false, isAdminRightsRequired: false }

it("handles a failed checkForUpdatesAndNotify background download", async () => {
  const updater = new DebUpdater(null, stubApp)
  const result = {
    updateInfo: { version: "2.0.0" },
    downloadPromise: Promise.reject(new Error("download failed")),
  } as any
  vi.spyOn(updater, "checkForUpdates").mockResolvedValue(result)

  await expect(updater.checkForUpdatesAndNotify()).resolves.toBe(result)
  await new Promise(resolve => setImmediate(resolve))
})

it("preserves fractional staged rollout percentages", async () => {
  const updater = new DebUpdater(null, stubApp)
  Object.defineProperty(updater, "stagingUserIdPromise", {
    value: { value: Promise.resolve("1aa70172-80f8-5cc4-8131-28f500800000") },
  })

  await expect((updater as any).isStagingMatch({ stagingPercentage: 0.5 })).resolves.toBe(true)
})

const UPDATE_INFO: UpdateInfo = {
  version: "2.0.0",
  files: [{ url: "TestApp-2.0.0.deb", sha512: "hash", size: 1024 }],
  path: "TestApp-2.0.0.deb",
  sha512: "hash",
  releaseDate: "2026-01-01T00:00:00.000Z",
}

/**
 * A packaged app's updater whose update check finds `info` on a stub feed. Its staging value (bytes 12..15 of the staging user id
 * / 0xffffffff) is ≈0.878: inside a 90% rollout, outside a 10% one.
 */
function createCheckingUpdater(dir: string, info: UpdateInfo, logger: ReturnType<typeof makeLogger>): DebUpdater {
  const updater = new DebUpdater(null, { ...stubApp, isPackaged: true, appUpdateConfigPath: path.join(dir, "app-update.yml"), userDataPath: dir, baseCachePath: dir })
  updater.logger = logger
  updater.crossOriginHeaders = () => []
  Object.defineProperty(updater, "stagingUserIdPromise", { value: { value: Promise.resolve("12a70172-80f8-5cc4-8131-28f5e0edd2a1") } })
  ;(updater as any).clientPromise = Promise.resolve({
    feedBaseUrl: new URL("https://feed.example.com/"),
    setRequestHeaders: () => {},
    getLatestVersion: () => Promise.resolve(info),
  })
  return updater
}

it.for([
  { reason: "the staged rollout withholds it", info: { ...UPDATE_INFO, stagingPercentage: 10 }, expected: "latest version: 2.0.0, this install is not in the staged rollout" },
  { reason: "it is older and downgrade is disallowed", info: { ...UPDATE_INFO, version: "0.9.0" }, expected: "latest version: 0.9.0, downgrade is disallowed" },
])("an update check that finds no update says why: $reason", async ({ info, expected }, context) => {
  const log = makeLogger()
  const updater = createCheckingUpdater(await context.tmpDir.getTempDir({ prefix: "update-not-available" }), info, log)

  await expect(updater.checkForUpdates()).resolves.toMatchObject({ isUpdateAvailable: false })
  expect(log.infos.filter(it => it.includes("is not available"))).toEqual([`Update for version 1.0.0 is not available (${expected}).`])
})

it("checkForUpdates: a failed automatic download emits error, and an app that ignores downloadPromise gets no unhandled rejection", async context => {
  const log = makeLogger()
  const updater = createCheckingUpdater(await context.tmpDir.getTempDir({ prefix: "download-promise" }), UPDATE_INFO, log)
  const failure = new Error("download failed")
  vi.spyOn(updater as any, "doDownloadUpdate").mockRejectedValue(failure)
  const errors: Array<Error> = []
  updater.on("error", (error: Error) => errors.push(error))
  const unhandledRejections: Array<unknown> = []
  const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)
  process.on("unhandledRejection", onUnhandledRejection)
  try {
    // the documented `await autoUpdater.checkForUpdates()`, which leaves downloadPromise alone
    const result = await updater.checkForUpdates()
    // Node reports a rejection that has no handler once the microtask queue is drained
    await new Promise(resolve => setImmediate(resolve))

    expect(errors).toEqual([failure])
    expect(unhandledRejections).toEqual([])
    // a caller that awaits downloadPromise still gets the rejection
    await expect(result?.downloadPromise).rejects.toBe(failure)
  } finally {
    process.off("unhandledRejection", onUnhandledRejection)
  }
})

describe("AppUpdater channel validation", () => {
  let updater: DebUpdater

  beforeEach(() => {
    updater = new DebUpdater(null, stubApp)
  })

  it("rejects an empty initial channel", () => {
    expect(() => (updater.channel = "")).toThrow(/Channel must be not an empty string/)
  })

  it("rejects a non-string initial channel", () => {
    expect(() => (updater.channel = 1 as any)).toThrow(/Channel must be a string/)
  })

  it("allows a configured channel to be reset", () => {
    updater.channel = "beta"
    updater.channel = null

    expect(updater.channel).toBeNull()
  })
})

// ─── BaseUpdater.sanitizeEnvPath — PATH sanitization ─────────────────────────
// Tests the extracted helper directly (vi.spyOn on ESM module exports is not
// possible; testing the pure function avoids that limitation entirely).

describe.ifNotWindows("BaseUpdater sanitizeEnvPath PATH handling", () => {
  let updater: DebUpdater

  beforeEach(() => {
    updater = new DebUpdater(null, stubApp)
    vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const sanitize = (p: string) => (updater as any).sanitizeEnvPath(p)

  it("removes a relative prefix from a mixed PATH", () => {
    const result = sanitize("./evil:/usr/bin:/usr/local/bin")
    const entries = result.split(path.delimiter)
    expect(entries).not.toContain("./evil")
    expect(entries).toContain("/usr/bin")
    expect(entries).toContain("/usr/local/bin")
  })

  it("removes a bare dot entry", () => {
    const result = sanitize(".:/usr/local/bin")
    expect(result.split(path.delimiter)).not.toContain(".")
    expect(result).toContain("/usr/local/bin")
  })

  it("removes a parent-traversal relative entry", () => {
    const result = sanitize("../bin:/usr/bin")
    expect(result.split(path.delimiter)).not.toContain("../bin")
    expect(result).toContain("/usr/bin")
  })

  it("keeps all absolute entries intact and in order", () => {
    expect(sanitize("/usr/sbin:/usr/bin:/sbin:/bin")).toBe("/usr/sbin:/usr/bin:/sbin:/bin")
  })

  it("produces an empty string when all entries are relative", () => {
    expect(sanitize("./a:../b:relative/c")).toBe("")
  })

  it("handles an already-empty PATH", () => {
    expect(sanitize("")).toBe("")
  })
})

// ─── BaseUpdater.spawnSyncLog — what a failed command wrote to stderr ─────────

describe("BaseUpdater spawnSyncLog stderr logging", () => {
  /** Runs `command` (without a shell, so it runs the same everywhere), expecting `failure`; returns what was logged at error level. */
  function loggedErrorsOfFailing(command: string, args: Array<string>, failure: RegExp): Array<string> {
    const updater = new DebUpdater(null, stubApp)
    const log = makeLogger()
    updater.logger = log
    expect(() => (updater as any).spawnSyncLog(command, args, {}, false)).toThrow(failure)
    return log.errors
  }

  it("logs what a failed command wrote to stderr", () => {
    expect(loggedErrorsOfFailing(process.execPath, ["-e", "process.stderr.write('boom'); process.exit(3)"], /exited with code 3/)).toEqual(["boom"])
  })

  it("logs no empty error line for a failed command that wrote nothing to stderr, such as `command -v` for a missing command", () => {
    expect(loggedErrorsOfFailing(process.execPath, ["-e", "process.exit(3)"], /exited with code 3/)).toEqual([])
  })

  it("logs no error line for a command that cannot be spawned, which has no stderr", () => {
    expect(loggedErrorsOfFailing("electron-updater-test-no-such-command", [], /ENOENT/)).toEqual([])
  })
})

// ─── AppImageUpdater.doInstall — APPIMAGE env var validation ─────────────────

describe("AppImageUpdater doInstall APPIMAGE env handling", () => {
  let updater: AppImageUpdater
  const originalAppimage = process.env.APPIMAGE

  beforeEach(() => {
    updater = new AppImageUpdater(null, stubApp)
    // Prevent real subprocess calls
    vi.spyOn(updater as any, "spawnSyncLog").mockReturnValue("")
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalAppimage == null) {
      delete process.env.APPIMAGE
    } else {
      process.env.APPIMAGE = originalAppimage
    }
  })

  it("throws when APPIMAGE is not set", () => {
    delete process.env.APPIMAGE
    expect(() => (updater as any).doInstall(installOpts)).toThrow()
  })

  it("throws when APPIMAGE is a relative path", () => {
    process.env.APPIMAGE = "relative/path/app.AppImage"
    expect(() => (updater as any).doInstall(installOpts)).toThrow(/not a valid absolute path/)
  })

  it("throws when APPIMAGE is a bare filename", () => {
    process.env.APPIMAGE = "app.AppImage"
    expect(() => (updater as any).doInstall(installOpts)).toThrow(/not a valid absolute path/)
  })

  it("proceeds past validation when APPIMAGE is a valid absolute path", () => {
    process.env.APPIMAGE = "/opt/app/myapp.AppImage"
    // It should fail AFTER the validation check (no update has been downloaded)
    // but NOT with our validation error message
    expect(() => (updater as any).doInstall(installOpts)).not.toThrow(/not a valid absolute path/)
  })
})

describe.ifNotWindows("AppImageUpdater doInstall file replacement", () => {
  afterEach(() => vi.unstubAllEnvs())

  async function setup(dir: string, downloaded: boolean, appImageName = "TestApp.AppImage") {
    const appImageFile = path.join(dir, appImageName)
    const installerPath = path.join(dir, "pending", "TestApp-2.0.0.AppImage")
    await outputFile(appImageFile, "old")
    if (downloaded) {
      await outputFile(installerPath, "new")
    }
    vi.stubEnv("APPIMAGE", appImageFile)
    // a dead AppImage FUSE mount on PATH fails every PATH lookup, as an empty PATH does
    vi.stubEnv("PATH", path.join(dir, "empty"))
    const updater = new AppImageUpdater(null, stubApp)
    Object.defineProperty(updater, "installerPath", { get: () => installerPath })
    ;(updater as any).downloadedUpdateHelper = { verifyDownloadedFilesSync: () => null }
    vi.spyOn(updater as any, "spawnLog").mockResolvedValue(true)
    return { appImageFile, installerPath, updater, install: () => (updater as any).doInstall({ ...installOpts, isForceRunAfter: true }) }
  }

  it("replaces the AppImage without a PATH lookup", async context => {
    const dir = await context.tmpDir.createTempDir()
    const { appImageFile, installerPath, install } = await setup(dir, true)
    expect(install()).toBe(true)
    expect(await readFile(appImageFile, "utf8")).toBe("new")
    expect(await pathExists(installerPath)).toBe(false)
    expect(await pathExists(path.join(dir, ".TestApp.AppImage.update"))).toBe(false)
  })

  it("installs a versioned AppImage under the new version's name", async context => {
    const dir = await context.tmpDir.createTempDir()
    const { appImageFile, updater, install } = await setup(dir, true, "TestApp-1.0.0.AppImage")
    const renamed = vi.fn()
    updater.on("appimage-filename-updated", renamed)
    expect(install()).toBe(true)
    const newFile = path.join(dir, "TestApp-2.0.0.AppImage")
    expect(await readFile(newFile, "utf8")).toBe("new")
    expect(await pathExists(appImageFile)).toBe(false)
    expect(renamed).toHaveBeenCalledWith(newFile)
  })

  // the update as downloaded and verified in this session, in the pending directory of a real download helper
  async function seedVerifiedDownload(dir: string, updater: AppImageUpdater, installerPath: string) {
    const helper = new DownloadedUpdateHelper(dir, makeLogger())
    const sha512 = await hashFile(installerPath)
    const fileInfo = { url: new URL("https://example.com/TestApp-2.0.0.AppImage"), info: { url: "TestApp-2.0.0.AppImage", sha512, size: 3 } }
    await helper.setDownloadedFile(installerPath, null, { version: "2.0.0", files: [fileInfo.info], path: "", sha512, releaseDate: "" }, fileInfo, "TestApp-2.0.0.AppImage", true)
    ;(updater as any).downloadedUpdateHelper = helper
    const errors: Error[] = []
    updater.on("error", (error: Error) => errors.push(error))
    return errors
  }

  it("installs the downloaded AppImage when it is unchanged", async context => {
    const dir = await context.tmpDir.createTempDir()
    const { appImageFile, installerPath, updater, install } = await setup(dir, true)
    const errors = await seedVerifiedDownload(dir, updater, installerPath)
    expect(install()).toBe(true)
    expect(await readFile(appImageFile, "utf8")).toBe("new")
    expect(errors).toEqual([])
  })

  it("does not install a downloaded AppImage that changed since it was verified", async context => {
    const dir = await context.tmpDir.createTempDir()
    const { appImageFile, installerPath, updater, install } = await setup(dir, true)
    const errors = await seedVerifiedDownload(dir, updater, installerPath)
    await outputFile(installerPath, "replaced")
    expect(install()).toBe(false)
    expect(await readFile(appImageFile, "utf8")).toBe("old")
    expect(errors.map(it => (it as any).code)).toEqual(["ERR_UPDATER_UPDATE_FILE_CHANGED"])
    // removed, so that the next update check downloads it again
    expect(await pathExists(installerPath)).toBe(false)
  })

  it("keeps the installed AppImage when the swap fails", async context => {
    const { appImageFile, install } = await setup(await context.tmpDir.createTempDir(), false)
    expect(install).toThrow()
    expect(await readFile(appImageFile, "utf8")).toBe("old")
  })
})

type SetupOptions = {
  cacheDir: string
  verifyUpdateFile: VerifyUpdateFile
  cancellationToken?: CancellationToken
  afterVerification?: (destinationFile: string) => Promise<void>
}

/**
 * Drives `executeDownload` on an AppImage updater with a caller-supplied verifier.
 *
 * `updateDownloaded` resolves with the `update-downloaded` payload if the download is ever announced as ready to
 * install — the public signal, rather than `taskOptions.done`, which `BaseUpdater.executeDownload` replaces with its
 * own closure (so a `done` mock passed in here would never be called on any path).
 */
function setupAppImageDownload({ cacheDir, verifyUpdateFile, cancellationToken = new CancellationToken(), afterVerification }: SetupOptions) {
  const helper = new DownloadedUpdateHelper(cacheDir, makeLogger())
  const updater = new AppImageUpdater(null, stubApp)
  updater.logger = null
  // @ts-expect-error accessing a protected property
  updater.downloadedUpdateHelper = helper
  updater.verifyUpdateFile = verifyUpdateFile

  const updateDownloaded = vi.fn()
  updater.on("update-downloaded", updateDownloaded)

  const taskOptions: DownloadExecutorTask = {
    fileExtension: "AppImage",
    fileInfo: {
      url: new URL("https://example.com/TestApp-2.0.0.AppImage"),
      info: { url: "TestApp-2.0.0.AppImage", sha512: "sha512-of-2.0.0", size: 1024 },
    },
    downloadUpdateOptions: {
      updateInfoAndProvider: {
        info: { version: "2.0.0", files: [], path: "", sha512: "", releaseDate: "" },
        // @ts-expect-error the provider only supplies the feed origin for the download headers: the download is on it, so a stub is enough
        provider: { feedBaseUrl: new URL("https://example.com/") },
      },
      requestHeaders: {},
      cancellationToken,
    },
    task: async destinationFile => {
      await outputFile(destinationFile, "new AppImage bytes")
    },
    afterVerification,
  }
  // @ts-expect-error accessing a protected method
  const downloadPromise: Promise<unknown> = updater.executeDownload(taskOptions)
  return { updater, helper, updateDownloaded, downloadPromise, finalFilePath: path.join(helper.cacheDirForPendingUpdate, "TestApp-2.0.0.AppImage") }
}

describe("BaseUpdater verifyUpdateFile integration", () => {
  it("removes the temp download and aborts before restoring original filename when verifyUpdateFile fails", async context => {
    const { mock, observations } = createVerifyUpdateFileMock(() => ({ response: "failure", message: "custom verification failed" }))
    const { updateDownloaded, downloadPromise } = setupAppImageDownload({ cacheDir: await context.tmpDir.createTempDir(), verifyUpdateFile: mock })

    const observation = await expectVerifyUpdateFileFailure({
      expect,
      downloadPromise,
      verifyUpdateFile: mock,
      observations,
      expectedErrorMessageSubstring: "custom verification failed",
    })

    expect(observation.originalUpdateFileName).toBe("TestApp-2.0.0.AppImage")
    expect(observation.packageFilePath).toBeUndefined()
    expect(updateDownloaded).not.toHaveBeenCalled()
  })

  it("fails closed when verifyUpdateFile returns a malformed result", async context => {
    // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
    const { mock, observations } = createVerifyUpdateFileMock(() => null)
    const { updateDownloaded, downloadPromise } = setupAppImageDownload({ cacheDir: await context.tmpDir.createTempDir(), verifyUpdateFile: mock })

    await expectVerifyUpdateFileFailure({
      expect,
      downloadPromise,
      verifyUpdateFile: mock,
      observations,
      expectedErrorMessageSubstring: "unknown error",
    })

    expect(updateDownloaded).not.toHaveBeenCalled()
  })

  it("fails closed when verifyUpdateFile reports failure without a message", async context => {
    // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
    const { mock, observations } = createVerifyUpdateFileMock(() => ({ response: "failure" }))
    const { updateDownloaded, downloadPromise } = setupAppImageDownload({ cacheDir: await context.tmpDir.createTempDir(), verifyUpdateFile: mock })

    await expectVerifyUpdateFileFailure({
      expect,
      downloadPromise,
      verifyUpdateFile: mock,
      observations,
      expectedErrorMessageSubstring: "unknown error",
    })

    expect(updateDownloaded).not.toHaveBeenCalled()
  })

  it("aborts after verification when the verifier cancels before rename", async context => {
    const cancellationToken = new CancellationToken()
    const { mock } = createVerifyUpdateFileMock(params => {
      params.cancellationToken?.cancel()
      return { response: "success" }
    })
    const { updateDownloaded, downloadPromise, finalFilePath } = setupAppImageDownload({
      cacheDir: await context.tmpDir.createTempDir(),
      verifyUpdateFile: mock,
      cancellationToken,
    })

    await expect(downloadPromise).rejects.toBeInstanceOf(CancellationError)
    expect(updateDownloaded).not.toHaveBeenCalled()
    expect(await pathExists(finalFilePath)).toBe(false)
  })

  it("skips verification entirely when the download was already cancelled", async context => {
    const cancellationToken = new CancellationToken()
    cancellationToken.cancel()
    const { mock } = createVerifyUpdateFileMock(() => ({ response: "success" }))
    const { updateDownloaded, downloadPromise } = setupAppImageDownload({
      cacheDir: await context.tmpDir.createTempDir(),
      verifyUpdateFile: mock,
      cancellationToken,
    })

    await expect(downloadPromise).rejects.toBeInstanceOf(CancellationError)
    expect(mock).not.toHaveBeenCalled()
    expect(updateDownloaded).not.toHaveBeenCalled()
  })

  it("runs afterVerification between a successful verification and the rename", async context => {
    const order: Array<string> = []
    const { mock } = createVerifyUpdateFileMock(() => {
      order.push("verify")
      return { response: "success" }
    })
    let finalFileExistedInAfterVerification: boolean | undefined
    const { updateDownloaded, downloadPromise, finalFilePath } = setupAppImageDownload({
      cacheDir: await context.tmpDir.createTempDir(),
      verifyUpdateFile: mock,
      afterVerification: async destinationFile => {
        order.push("afterVerification")
        expect(path.basename(destinationFile)).toBe("temp-TestApp-2.0.0.AppImage")
        finalFileExistedInAfterVerification = await pathExists(finalFilePath)
      },
    })

    await downloadPromise
    expect(order).toEqual(["verify", "afterVerification"])
    // it still operates on the temporary name — the rename has not happened yet
    expect(finalFileExistedInAfterVerification).toBe(false)
    expect(updateDownloaded).toHaveBeenCalledTimes(1)
    expect(await pathExists(finalFilePath)).toBe(true)
  })

  it("defers the AppImage executable bit out of the download task and into afterVerification", async context => {
    const updater = new AppImageUpdater(null, stubApp)
    updater.logger = null
    const originalAppimage = process.env.APPIMAGE
    process.env.APPIMAGE = "/opt/app/myapp.AppImage"
    try {
      let captured: DownloadExecutorTask | undefined
      // @ts-expect-error stubbing a protected method to capture what doDownloadUpdate hands to the shared pipeline
      updater.executeDownload = async (taskOptions: DownloadExecutorTask) => {
        captured = taskOptions
        return { updateFile: "" }
      }
      ;(updater as any).httpExecutor = { download: async (_url: URL, destination: string) => outputFile(destination, "new AppImage bytes") }

      // @ts-expect-error accessing a protected method
      await updater.doDownloadUpdate({
        updateInfoAndProvider: {
          info: { version: "2.0.0", files: [{ url: "TestApp-2.0.0.AppImage", sha512: "sha512-of-2.0.0", size: 1024 }], path: "", sha512: "", releaseDate: "" },
          // only resolveFiles is reached before executeDownload is stubbed out
          provider: {
            resolveFiles: () => [{ url: new URL("https://example.com/TestApp-2.0.0.AppImage"), info: { url: "TestApp-2.0.0.AppImage", sha512: "sha512-of-2.0.0", size: 1024 } }],
          } as any,
        },
        requestHeaders: {},
        cancellationToken: new CancellationToken(),
        disableDifferentialDownload: true,
      })

      expect(captured!.afterVerification).toBeDefined()

      const destinationFile = path.join(await context.tmpDir.createTempDir(), "temp-TestApp-2.0.0.AppImage")
      await captured!.task(destinationFile, {} as any, null, () => Promise.resolve())
      expect(await pathExists(destinationFile)).toBe(true)

      // Windows carries no POSIX permission bits (`fs.chmod` only toggles the read-only attribute there, and
      // `stat().mode & 0o111` is always 0), so the executable-bit half of this test is guarded inline and the
      // rest — that AppImageUpdater supplies `afterVerification` at all, and that the task writes the file —
      // keeps running everywhere.
      if (process.platform !== "win32") {
        // the downloaded, not-yet-verified file must not be runnable
        expect((await stat(destinationFile)).mode & 0o111).toBe(0)
      }

      await captured!.afterVerification!(destinationFile)

      if (process.platform !== "win32") {
        expect((await stat(destinationFile)).mode & 0o111).not.toBe(0)
      }
    } finally {
      if (originalAppimage == null) {
        delete process.env.APPIMAGE
      } else {
        process.env.APPIMAGE = originalAppimage
      }
    }
  })

  it("never runs afterVerification when verification fails", async context => {
    const afterVerification = vi.fn(() => Promise.resolve())
    const { mock, observations } = createVerifyUpdateFileMock(() => ({ response: "failure", message: "nope" }))
    const { downloadPromise } = setupAppImageDownload({
      cacheDir: await context.tmpDir.createTempDir(),
      verifyUpdateFile: mock,
      afterVerification,
    })

    await expectVerifyUpdateFileFailure({ expect, downloadPromise, verifyUpdateFile: mock, observations, expectedErrorMessageSubstring: "nope" })
    expect(afterVerification).not.toHaveBeenCalled()
  })
})

describe("doDownloadUpdate when the update info has no file for the target", () => {
  /** NsisUpdater's own rule always picks a file (the first one when there is no .exe), so only a subclass's rule can find none. */
  class NsisUpdaterWithoutFile extends NsisUpdater {
    protected findUpdateFile(): null {
      return null
    }
  }

  const targets: Array<{ extension: string; UpdaterClass: new (options: null, app: AppAdapter) => BaseUpdater; urls: Array<string> }> = [
    { extension: "AppImage", UpdaterClass: AppImageUpdater, urls: ["TestApp-2.0.0.deb", "TestApp-2.0.0.rpm", "TestApp-2.0.0.pacman"] },
    { extension: "deb", UpdaterClass: DebUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.rpm", "TestApp-2.0.0.pacman"] },
    { extension: "rpm", UpdaterClass: RpmUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.deb", "TestApp-2.0.0.pacman"] },
    { extension: "pacman", UpdaterClass: PacmanUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.deb", "TestApp-2.0.0.rpm"] },
    { extension: "exe", UpdaterClass: NsisUpdaterWithoutFile, urls: ["TestApp-Setup-2.0.0.exe"] },
  ]

  it.each(targets)(".$extension: rejects with ERR_UPDATER_UPDATE_FILE_NOT_FOUND and downloads nothing", async ({ extension, UpdaterClass, urls }) => {
    const updater = new UpdaterClass(null, stubApp)
    updater.logger = null
    const executeDownload = vi.spyOn(updater as any, "executeDownload").mockResolvedValue({ updateFile: "" })
    const files = urls.map(url => ({ url: new URL(`https://example.com/${url}`), info: { url, sha512: `sha512-of-${url}`, size: 1024 } }))

    await expect(
      (updater as any).doDownloadUpdate({
        updateInfoAndProvider: { info: { version: "2.0.0", files: files.map(it => it.info), path: "", sha512: "", releaseDate: "" }, provider: { resolveFiles: () => files } },
        requestHeaders: {},
        cancellationToken: new CancellationToken(),
        disableDifferentialDownload: true,
      })
    ).rejects.toMatchObject({
      code: "ERR_UPDATER_UPDATE_FILE_NOT_FOUND",
      message: `No .${extension} file in the files of update 2.0.0. See https://www.electron.build/docs/migration/v27-runtime-changes#updates-without-a-file-for-the-target-are-rejected`,
    })
    expect(executeDownload).not.toHaveBeenCalled()
  })
})
