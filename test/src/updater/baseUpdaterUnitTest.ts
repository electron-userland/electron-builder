import { createHash } from "crypto"
import * as path from "path"
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest"
import { CancellationToken } from "electron-updater"
import { AppImageUpdater, AppUpdater, DebUpdater, NsisUpdater, PacmanUpdater, RpmUpdater, type BaseUpdater, type VerifyUpdateFile } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { appImageFileError } from "electron-updater/src/AppImageUpdater"
import { loggedArgs, type InstallOptions } from "electron-updater/src/BaseUpdater"
import { DownloadedUpdateHelper } from "electron-updater/src/DownloadedUpdateHelper"
import type { DownloadExecutorTask } from "electron-updater/src/AppUpdater"
import { chmod, mkdir, outputFile, pathExists, readFile, stat } from "fs-extra"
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

// the ELF machines (e_machine) of x64 and arm64 executables
const EM_X86_64 = 62
const EM_AARCH64 = 183

/**
 * An ELF executable of the ELF machine `machine`, as far as the AppImage updater reads it: the ELF magic, the class, the byte order of the
 * header fields (EI_DATA: 1 little-endian, 2 big-endian) and e_machine at byte 18, then `content`.
 */
function elfExecutable(machine: number, byteOrder = 1, content = "AppImage"): Buffer {
  const header = Buffer.alloc(64)
  header.write("\x7fELF", 0, "latin1")
  header.writeUInt8(2, 4)
  header.writeUInt8(byteOrder, 5)
  header.writeUInt8(1, 6)
  if (byteOrder === 2) {
    header.writeUInt16BE(machine, 18)
  } else {
    header.writeUInt16LE(machine, 18)
  }
  return Buffer.concat([header, Buffer.from(content)])
}

// an AppImage the test host runs: of the ELF machine of its arch (the updater compares no machine on other arches)
const HOST_MACHINE = ({ x64: EM_X86_64, arm64: EM_AARCH64, ia32: 3, arm: 40 } as Record<string, number | undefined>)[process.arch] ?? EM_X86_64

/** Runs the rest of the test as a process of `arch`. */
function stubProcessArch(arch: string): void {
  const realArch = Object.getOwnPropertyDescriptor(process, "arch")
  Object.defineProperty(process, "arch", { ...realArch, value: arch })
  onTestFinished(() => {
    if (realArch != null) {
      Object.defineProperty(process, "arch", realArch)
    }
  })
}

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

describe("AppUpdater stagingPercentage of latest*.yml", () => {
  // a user id's staging value is bytes 12..15 of the UUID / 0xffffffff: ≈0.0039, ≈0.05, ≈0.1225 and ≈0.879 for these
  const USER_AT_0_39_PERCENT = "12a70172-80f8-5cc4-8131-28f501000000"
  const USER_AT_5_PERCENT = "12a70172-80f8-5cc4-8131-28f50ccccccc"
  const USER_AT_12_25_PERCENT = "12a70172-80f8-5cc4-8131-28f51f5c28f5"
  const USER_AT_88_PERCENT = "12a70172-80f8-5cc4-8131-28f5e0edd2a1"

  // latest*.yml is parsed without a schema, so stagingPercentage can hold a string or any other YAML value
  function isStagingMatch(stagingUserId: string, stagingPercentage: unknown): Promise<boolean> {
    const updater = new DebUpdater(null, stubApp)
    Object.defineProperty(updater, "stagingUserIdPromise", { value: { value: Promise.resolve(stagingUserId) } })
    return (updater as any).isStagingMatch({ stagingPercentage })
  }

  it('reads "10%" as 10', async () => {
    expect(await isStagingMatch(USER_AT_5_PERCENT, 10)).toBe(true)
    expect(await isStagingMatch(USER_AT_5_PERCENT, "10%")).toBe(true)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, 10)).toBe(false)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, "10%")).toBe(false)
  })

  it('reads 50 and "50" alike', async () => {
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, 50)).toBe(true)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, "50")).toBe(true)
    expect(await isStagingMatch(USER_AT_88_PERCENT, 50)).toBe(false)
    expect(await isStagingMatch(USER_AT_88_PERCENT, "50")).toBe(false)
  })

  it("honours a fractional percentage, as a number or a string", async () => {
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, 12)).toBe(false)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, 12.5)).toBe(true)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, "12.5")).toBe(true)
  })

  // through Number(): "" and " " are 0, true is 1 and "0x32" is 50, where parseFloat would read NaN, NaN and 0
  it("reads a value that Number() converts with Number()", async () => {
    expect(await isStagingMatch(USER_AT_0_39_PERCENT, "")).toBe(false)
    expect(await isStagingMatch(USER_AT_0_39_PERCENT, " ")).toBe(false)
    expect(await isStagingMatch(USER_AT_0_39_PERCENT, false)).toBe(false)
    expect(await isStagingMatch(USER_AT_0_39_PERCENT, true)).toBe(true)
    expect(await isStagingMatch(USER_AT_5_PERCENT, true)).toBe(false)
    expect(await isStagingMatch(USER_AT_12_25_PERCENT, "0x32")).toBe(true)
  })

  // the last two, a YAML mapping whose toString key is not a function and a list that holds one, make Number() throw; isStagingMatch reads a mapping or a list as NaN without calling Number()
  it.each(["abc", "Infinity", [5], { toString: 1 }, [{ toString: 1 }]])("applies no staging for a stagingPercentage of %j", async stagingPercentage => {
    expect(await isStagingMatch(USER_AT_88_PERCENT, stagingPercentage)).toBe(true)
  })
})

describe("AppUpdater channel validation", () => {
  const CHANNEL_DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#autoupdater-channel-validated"
  let updater: DebUpdater

  beforeEach(() => {
    updater = new DebUpdater(null, stubApp)
  })

  it("rejects an empty initial channel", () => {
    expect(() => (updater.channel = "")).toThrow(/Channel must be not an empty string/)
    expect(() => (updater.channel = "")).toThrow(CHANNEL_DOCS)
  })

  it("rejects a non-string initial channel", () => {
    expect(() => (updater.channel = 1 as any)).toThrow(/Channel must be a string/)
    expect(() => (updater.channel = 1 as any)).toThrow(CHANNEL_DOCS)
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

  const NEW_APPIMAGE = elfExecutable(HOST_MACHINE, 1, "new")

  async function setup(dir: string, downloaded: boolean, appImageName = "TestApp.AppImage", installer: { name?: string; content?: Buffer } = {}) {
    const appImageFile = path.join(dir, appImageName)
    const installerPath = path.join(dir, "pending", installer.name ?? "TestApp-2.0.0.AppImage")
    await outputFile(appImageFile, "old")
    if (downloaded) {
      await outputFile(installerPath, installer.content ?? NEW_APPIMAGE)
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
    expect(await readFile(appImageFile)).toEqual(NEW_APPIMAGE)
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
    expect(await readFile(newFile)).toEqual(NEW_APPIMAGE)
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
    expect(await readFile(appImageFile)).toEqual(NEW_APPIMAGE)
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
    const dir = await context.tmpDir.getTempDir({ prefix: "appimage-swap" })
    const { appImageFile, install } = await setup(dir, true, "TestApp-1.0.0.AppImage")
    // a directory where the new AppImage goes: the rename fails
    await mkdir(path.join(dir, "TestApp-2.0.0.AppImage"))
    expect(install).toThrow()
    expect(await readFile(appImageFile, "utf8")).toBe("old")
    expect(await pathExists(path.join(dir, ".TestApp-1.0.0.AppImage.update"))).toBe(false)
  })

  it.for([
    { name: "a Windows installer", content: Buffer.from("MZ\x90\x00\x03\x00\x00\x00 TestApp Setup 2.0.0.exe", "latin1") },
    { name: "an arm64 AppImage", content: elfExecutable(EM_AARCH64) },
  ])("keeps the installed AppImage of an x64 app when the update is $name, and removes the update", async ({ content }, context) => {
    stubProcessArch("x64")
    const dir = await context.tmpDir.getTempDir({ prefix: "appimage-other-arch" })
    const { appImageFile, installerPath, updater, install } = await setup(dir, true, "TestApp-1.0.0.AppImage", { content })
    const errors = await seedVerifiedDownload(dir, updater, installerPath)
    expect(install()).toBe(false)
    expect(await readFile(appImageFile, "utf8")).toBe("old")
    expect(await pathExists(path.join(dir, "TestApp-2.0.0.AppImage"))).toBe(false)
    expect(errors.map(it => (it as any).code)).toEqual(["ERR_UPDATER_INVALID_UPDATE_FILE"])
    // removed, so that a later install does not try it again
    expect(await pathExists(installerPath)).toBe(false)
  })

  it("installs the AppImage executable whatever the mode of the downloaded file", async context => {
    const dir = await context.tmpDir.getTempDir({ prefix: "appimage-mode" })
    const { appImageFile, installerPath, install } = await setup(dir, true)
    // a pending update cached by an earlier launch that lost its executable bit
    await chmod(installerPath, 0o644)
    expect(install()).toBe(true)
    expect((await stat(appImageFile)).mode & 0o777).toBe(0o755)
  })

  // the name of the update file comes from the update info, or from the update cache for a pending update: the installed AppImage takes it
  // only when it is the name of an AppImage that is not hidden
  it.for([".TestApp-2.0.0.AppImage", "TestApp-2.0.0", ".profile"])("installs an update named %j under the name of the installed AppImage", async (installerName, context) => {
    const dir = await context.tmpDir.getTempDir({ prefix: "appimage-name" })
    const { appImageFile, install } = await setup(dir, true, "TestApp-1.0.0.AppImage", { name: installerName })
    expect(install()).toBe(true)
    expect(await readFile(appImageFile)).toEqual(NEW_APPIMAGE)
    expect(await pathExists(path.join(dir, installerName))).toBe(false)
  })

  it("emits an error when the installed AppImage does not start", async context => {
    const { updater, install } = await setup(await context.tmpDir.getTempDir({ prefix: "appimage-relaunch" }), true)
    const startError = new Error("spawn ENOEXEC")
    vi.spyOn(updater as any, "spawnLog").mockRejectedValue(startError)
    const errors: Array<Error> = []
    updater.on("error", (error: Error) => errors.push(error))
    expect(install()).toBe(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(errors).toEqual([startError])
  })
})

type SetupOptions = {
  cacheDir: string
  verifyUpdateFile?: VerifyUpdateFile
  updateInfo?: UpdateInfo
  cancellationToken?: CancellationToken
  afterVerification?: (destinationFile: string) => Promise<void>
}

/**
 * Drives `executeDownload` on an AppImage updater with an optional custom verifier.
 *
 * `updateDownloaded` resolves with the `update-downloaded` payload if the download is ever announced as ready to
 * install — the public signal, rather than `taskOptions.done`, which `BaseUpdater.executeDownload` replaces with its
 * own closure (so a `done` mock passed in here would never be called on any path).
 */
function setupAppImageDownload({ cacheDir, verifyUpdateFile, updateInfo, cancellationToken = new CancellationToken(), afterVerification }: SetupOptions) {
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
        info: updateInfo ?? { version: "2.0.0", files: [], path: "", sha512: "", releaseDate: "" },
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
  it.for(["default", "custom"])("accepts non-cloneable provider metadata with the %s verifier", async (verifier, context) => {
    const updateInfo = { version: "2.0.0", files: [], releaseDate: "", getReleaseUrl: () => "https://example.com/releases/2.0.0" }
    const { mock, observations } = createVerifyUpdateFileMock(() => ({ response: "success" }))
    const { downloadPromise, updateDownloaded } = setupAppImageDownload({
      cacheDir: await context.tmpDir.createTempDir(),
      updateInfo,
      verifyUpdateFile: verifier === "custom" ? mock : undefined,
    })

    await downloadPromise
    expect(updateDownloaded).toHaveBeenCalledTimes(1)
    if (verifier === "custom") {
      expect(observations[0].updateInfo).toBe(updateInfo)
    }
  })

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
    expect(observation.updateInfo.version).toBe("2.0.0")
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
      ;(updater as any).httpExecutor = { download: async (_url: URL, destination: string) => outputFile(destination, elfExecutable(HOST_MACHINE)) }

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
  // each updater takes only a file of its own type: not one of another Linux package type, of another platform, or named without an extension
  const targets: Array<{ extension: string; UpdaterClass: new (options: null, app: AppAdapter) => BaseUpdater; urls: Array<string> }> = [
    { extension: "AppImage", UpdaterClass: AppImageUpdater, urls: ["TestApp-2.0.0.deb", "TestApp-2.0.0.rpm", "TestApp-2.0.0.pacman", "TestApp Setup 2.0.0.exe", "TestApp-2.0.0"] },
    { extension: "deb", UpdaterClass: DebUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.rpm", "TestApp-2.0.0.pacman", "TestApp Setup 2.0.0.exe"] },
    { extension: "rpm", UpdaterClass: RpmUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.deb", "TestApp-2.0.0.pacman", "TestApp-2.0.0-mac.zip"] },
    { extension: "pacman", UpdaterClass: PacmanUpdater, urls: ["TestApp-2.0.0.AppImage", "TestApp-2.0.0.deb", "TestApp-2.0.0.rpm", "TestApp-2.0.0.tar.gz"] },
    { extension: "exe", UpdaterClass: NsisUpdater, urls: ["TestApp-2.0.0.msi", "TestApp-2.0.0-win.zip"] },
  ]

  it.each(targets)(".$extension: rejects with ERR_UPDATER_UPDATE_FILE_NOT_FOUND and downloads nothing", async ({ extension, UpdaterClass, urls }) => {
    const updater = new UpdaterClass(null, stubApp)
    updater.logger = null
    const executeDownload = vi.spyOn(updater as any, "executeDownload").mockResolvedValue({ updateFile: "" })
    const files = urls.map(url => ({ url: new URL(`https://example.com/${url}`), info: { url, sha512: `sha512-of-${url}`, size: 1024 } }))

    const error = await (updater as any)
      .doDownloadUpdate({
        updateInfoAndProvider: { info: { version: "2.0.0", files: files.map(it => it.info), path: "", sha512: "", releaseDate: "" }, provider: { resolveFiles: () => files } },
        requestHeaders: {},
        cancellationToken: new CancellationToken(),
        disableDifferentialDownload: true,
      })
      .then(
        () => null,
        (e: Error) => e
      )
    expect(error).toMatchObject({ code: "ERR_UPDATER_UPDATE_FILE_NOT_FOUND" })
    expect(error.message).toMatch(new RegExp(`^No \\.${extension} file in the files of update 2\\.0\\.0`))
    expect(error.message).toMatch(/ See https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#update-file-type$/)
    expect(executeDownload).not.toHaveBeenCalled()
  })
})

// An AppImage update replaces the installed AppImage: it is an ELF executable of the machine of the running app (process.arch)
describe("appImageFileError", () => {
  const withByte = (file: Buffer, offset: number, value: number) => {
    const result = Buffer.from(file)
    result.writeUInt8(value, offset)
    return result
  }

  it.for([
    { name: "an x64 AppImage on x64", arch: "x64", file: elfExecutable(EM_X86_64), isAppImage: true },
    { name: "an arm64 AppImage on arm64", arch: "arm64", file: elfExecutable(EM_AARCH64), isAppImage: true },
    { name: "an x64 AppImage whose ELF header is big-endian, on x64", arch: "x64", file: elfExecutable(EM_X86_64, 2), isAppImage: true },
    { name: "any ELF executable on an arch whose ELF machine is not compared", arch: "riscv64", file: elfExecutable(EM_X86_64), isAppImage: true },
    { name: "an arm64 AppImage on x64", arch: "x64", file: elfExecutable(EM_AARCH64), isAppImage: false },
    { name: "an x64 AppImage on arm64", arch: "arm64", file: elfExecutable(EM_X86_64), isAppImage: false },
    { name: "a Windows installer", arch: "x64", file: Buffer.from("MZ\x90\x00\x03\x00\x00\x00 TestApp Setup 2.0.0.exe", "latin1"), isAppImage: false },
    { name: "an x64 ELF header without the ELF magic", arch: "x64", file: withByte(elfExecutable(EM_X86_64), 0, 0x4d), isAppImage: false },
    { name: "an x64 ELF header without a byte order", arch: "x64", file: withByte(elfExecutable(EM_X86_64), 5, 0), isAppImage: false },
    { name: "a file that ends inside the ELF header", arch: "x64", file: elfExecutable(EM_X86_64).subarray(0, 19), isAppImage: false },
  ])("$name: $isAppImage", async ({ arch, file, isAppImage }, context) => {
    const filePath = path.join(await context.tmpDir.getTempDir({ prefix: "appimage-file" }), "TestApp-2.0.0.AppImage")
    await outputFile(filePath, file)
    stubProcessArch(arch)
    const error = appImageFileError(filePath)
    if (isAppImage) {
      expect(error).toBeNull()
    } else {
      expect(error).toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_FILE" })
      expect(error?.message).toMatch(/ See https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#update-file-type$/)
    }
  })
})

// the update is checked after the download, and before an update cached by an earlier launch is announced as downloaded
describe("AppImageUpdater download of an update that is not an AppImage for the app's arch", () => {
  afterEach(() => vi.unstubAllEnvs())

  const UPDATE_FILE_NAME = "TestApp-2.0.0.AppImage"

  /** doDownloadUpdate of the AppImage update 2.0.0 whose file holds `content`, with a download that writes it. */
  function downloadUpdate(cacheDir: string, content: Buffer) {
    vi.stubEnv("APPIMAGE", "/opt/app/TestApp-1.0.0.AppImage")
    const updater = new AppImageUpdater(null, stubApp)
    updater.logger = null
    const helper = new DownloadedUpdateHelper(cacheDir, makeLogger())
    ;(updater as any).downloadedUpdateHelper = helper
    const download = vi.fn((_url: URL, destination: string) => outputFile(destination, content).then(() => destination))
    ;(updater as any).httpExecutor = { download }
    const updateDownloaded = vi.fn()
    updater.on("update-downloaded", updateDownloaded)
    const { fileInfo, updateInfo } = updateOf(content)
    const result: Promise<unknown> = (updater as any).doDownloadUpdate({
      // the download is on the feed's origin: no crossOriginHeaders is asked
      updateInfoAndProvider: { info: updateInfo, provider: { resolveFiles: () => [fileInfo], feedBaseUrl: new URL("https://example.com/") } },
      requestHeaders: {},
      cancellationToken: new CancellationToken(),
      disableDifferentialDownload: true,
    })
    return { result, download, updateDownloaded, updateFile: path.join(helper.cacheDirForPendingUpdate, UPDATE_FILE_NAME) }
  }

  function updateOf(content: Buffer) {
    const sha512 = createHash("sha512").update(content).digest("base64")
    const fileInfo = { url: new URL(`https://example.com/${UPDATE_FILE_NAME}`), info: { url: UPDATE_FILE_NAME, sha512, size: content.length } }
    return { fileInfo, updateInfo: { version: "2.0.0", files: [fileInfo.info], path: "", sha512: "", releaseDate: "" } }
  }

  it.for([
    { name: "a Windows installer", content: Buffer.from("MZ\x90\x00\x03\x00\x00\x00 TestApp Setup 2.0.0.exe", "latin1") },
    { name: "an arm64 AppImage", content: elfExecutable(EM_AARCH64) },
  ])("an x64 app does not announce $name as downloaded", async ({ content }, context) => {
    stubProcessArch("x64")
    const { result, updateDownloaded, updateFile } = downloadUpdate(await context.tmpDir.getTempDir({ prefix: "appimage-download" }), content)
    // named by the update's file name, not by the temporary file the download writes
    await expect(result).rejects.toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_FILE", message: expect.stringContaining(`The update file ${UPDATE_FILE_NAME} is `) })
    expect(updateDownloaded).not.toHaveBeenCalled()
    expect(await pathExists(updateFile)).toBe(false)
  })

  it("an x64 app announces an x64 AppImage as downloaded", async context => {
    stubProcessArch("x64")
    const { result, updateDownloaded, updateFile } = downloadUpdate(await context.tmpDir.getTempDir({ prefix: "appimage-download" }), elfExecutable(EM_X86_64))
    await result
    expect(updateDownloaded).toHaveBeenCalledTimes(1)
    expect(await pathExists(updateFile)).toBe(true)
  })

  it("an x64 app does not announce an arm64 AppImage that an earlier launch cached, and removes it", async context => {
    stubProcessArch("x64")
    const cacheDir = await context.tmpDir.getTempDir({ prefix: "appimage-cached" })
    const content = elfExecutable(EM_AARCH64)
    // downloaded by an earlier launch: the file and its update-info.json in the pending directory
    const earlierLaunch = new DownloadedUpdateHelper(cacheDir, makeLogger())
    const cachedFile = path.join(earlierLaunch.cacheDirForPendingUpdate, UPDATE_FILE_NAME)
    await outputFile(cachedFile, content)
    const { fileInfo, updateInfo } = updateOf(content)
    await earlierLaunch.setDownloadedFile(cachedFile, null, updateInfo, fileInfo, UPDATE_FILE_NAME, true)

    const { result, download, updateDownloaded } = downloadUpdate(cacheDir, content)
    await expect(result).rejects.toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_FILE" })
    expect(download).not.toHaveBeenCalled()
    expect(updateDownloaded).not.toHaveBeenCalled()
    expect(await pathExists(cachedFile)).toBe(false)
  })
})

it("loggedArgs joins the arguments with commas and shows one of several lines, such as a script, by its first line", () => {
  expect(loggedArgs(["-i", "/tmp/a b.deb"])).toBe("-i,/tmp/a b.deb")
  expect(loggedArgs(["-c", "# install the update\nexit 0\n", "update.deb"])).toBe("-c,# install the update …,update.deb")
})

describe("AppUpdater.executeDownload without a done step", () => {
  // BaseUpdater and MacUpdater always pass one; the task type leaves it optional
  it("finishes the download", async context => {
    const cacheDir = await context.tmpDir.createTempDir()
    const helper = new DownloadedUpdateHelper(cacheDir, makeLogger())
    const updater = new AppImageUpdater(null, stubApp)
    updater.logger = null
    // @ts-expect-error accessing a protected property
    updater.downloadedUpdateHelper = helper
    updater.verifyUpdateFile = createVerifyUpdateFileMock(() => ({ response: "success" })).mock

    const taskOptions: DownloadExecutorTask = {
      fileExtension: "AppImage",
      fileInfo: {
        url: new URL("https://example.com/TestApp-2.0.0.AppImage"),
        info: { url: "TestApp-2.0.0.AppImage", sha512: "sha512-of-2.0.0", size: 1024 },
      },
      downloadUpdateOptions: {
        updateInfoAndProvider: {
          info: { version: "2.0.0", files: [], path: "", sha512: "", releaseDate: "" },
          // @ts-expect-error the provider only supplies the feed origin for the download headers, so a stub with only that is enough
          provider: { feedBaseUrl: new URL("https://example.com/") },
        },
        requestHeaders: {},
        cancellationToken: new CancellationToken(),
      },
      task: async destinationFile => {
        await outputFile(destinationFile, "new AppImage bytes")
      },
    }

    // AppUpdater's own executeDownload: BaseUpdater's override always adds a done step
    // @ts-expect-error accessing a protected method
    const result = await AppUpdater.prototype.executeDownload.call(updater, taskOptions)

    const finalFilePath = path.join(helper.cacheDirForPendingUpdate, "TestApp-2.0.0.AppImage")
    expect(result).toMatchObject({ updateFile: finalFilePath })
    expect(await readFile(finalFilePath, "utf8")).toBe("new AppImage bytes")
  })
})
