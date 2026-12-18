import { serializeToYaml } from "builder-util"
import { GenericServerOptions } from "builder-util-runtime"
import { NsisUpdater } from "electron-updater"
import { createHash } from "crypto"
import fs from "fs"
import fsExtra from "fs-extra"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { EventEmitter } from "events"
import Module from "module"
import { afterEach, describe, test, vi } from "vitest"
import { createLocalServer } from "../helpers/launchAppCrossPlatform.js"
import { createNsisUpdater, writeUpdateConfig } from "../helpers/updaterTestUtil.js"

// The installer of an update needs elevation (a User Account Control prompt) when the current user cannot write to the install folder of
// the app. NsisUpdater.installAccess() tells, by creating and removing a file there (Node's fs.access does not read Windows ACLs), and
// allowAdministratorPrompt = false makes a download, and the install of an update that was downloaded before, fail instead. The tests may run as root, which may write anywhere, so the
// attempts to create a file in the install folder are refused here.

const DOCS = "https://www.electron.build/docs/features/auto-update#windows-install-access"
const config = { retry: 3 }

const realExecPath = Object.getOwnPropertyDescriptor(process, "execPath")
afterEach(() => {
  if (realExecPath != null) {
    Object.defineProperty(process, "execPath", realExecPath)
  }
  vi.restoreAllMocks()
})

/** An NsisUpdater whose process runs from `<tmp>/TestApp/TestApp.exe`. */
async function createUpdater(tmpDir: TmpDir): Promise<{ updater: NsisUpdater; installFolder: string }> {
  const installFolder = path.join(await tmpDir.getTempDir({ prefix: "nsis-install-access" }), "TestApp")
  const execPath = path.join(installFolder, "TestApp.exe")
  await fsExtra.outputFile(execPath, "app")
  Object.defineProperty(process, "execPath", { ...realExecPath, value: execPath })
  return { updater: await createNsisUpdater("1.0.0"), installFolder }
}

/** Creating a file in `dir` (wx) throws `error`. Every other path is opened as usual. */
function refuseCreateIn(dir: string, error: unknown) {
  const openSync = fs.openSync
  return vi.spyOn(fs, "openSync").mockImplementation((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (flags === "wx" && path.dirname(String(file)) === dir) {
      throw error
    }
    return openSync(file, flags ?? "r", mode)
  })
}

function refusal(code: string) {
  return Object.assign(new Error(`${code}: open refused`), { code })
}

/** The files that were created (wx) in `dir`. */
function createdIn(dir: string): Array<string> {
  return vi
    .mocked(fs.openSync)
    .mock.calls.filter(call => call[1] === "wx" && path.dirname(String(call[0])) === dir)
    .map(call => String(call[0]))
}

describe("NsisUpdater.installAccess", () => {
  test("an install folder the user can create files in is writable, and the file created to find out is removed", async ({ expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    const openSync = vi.spyOn(fs, "openSync")
    expect(updater.installAccess()).toEqual({ installDirectory: installFolder, status: "writable", reason: null })
    // found out by creating a file in the folder of process.execPath
    expect(createdIn(installFolder)).toHaveLength(1)
    expect(openSync.mock.results.every(it => it.type === "return")).toBe(true)
    expect(await fsExtra.readdir(installFolder)).toEqual(["TestApp.exe"])
  })

  test.for(["EACCES", "EPERM", "EROFS"])("an install folder the user cannot create files in (%s) needs an administrator", async (code, { expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    refuseCreateIn(installFolder, refusal(code))
    expect(updater.installAccess()).toEqual({
      installDirectory: installFolder,
      status: "administrator-required",
      reason: `the current user cannot create files in ${installFolder} (${code})`,
    })
    expect(await fsExtra.readdir(installFolder)).toEqual(["TestApp.exe"])
  })

  // an error that says nothing about the user's rights does not stop updates
  test.for([
    ["an error with another code", refusal("EBUSY")],
    ["an error without a code", new Error("open failed")],
    ["something that is not an error", "open failed"],
  ] as const)("does not throw when it cannot be told (%s): that counts as writable", async ([, error], { expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    refuseCreateIn(installFolder, error)
    expect(updater.installAccess()).toEqual({ installDirectory: installFolder, status: "writable", reason: null })
    expect(createdIn(installFolder)).toHaveLength(1)
  })

  // asked of the file system itself, nothing is replaced
  test("an install folder that is missing (ENOENT) cannot be told, and counts as writable", async ({ expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    await fsExtra.remove(installFolder)
    expect(updater.installAccess()).toEqual({ installDirectory: installFolder, status: "writable", reason: null })
  })

  // a user who may create files in the folder but not delete them can still write there
  test("is writable when the file created to find out cannot be removed", async ({ expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    const unlinkSync = vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw refusal("EACCES")
    })
    expect(updater.installAccess().status).toBe("writable")
    expect(unlinkSync).toHaveBeenCalledTimes(1)
    expect(path.dirname(String(unlinkSync.mock.calls[0][0]))).toBe(installFolder)
  })
})

describe("NsisUpdater.allowAdministratorPrompt, download", () => {
  const INSTALLER = Buffer.from("electron-builder install access test installer payload, not a real executable")
  const INSTALLER_NAME = "TestApp Setup 1.1.0.exe"

  /** A local update server with the update 1.1.0, and an updater of `<tmp>/TestApp/TestApp.exe` that uses it. */
  async function updaterAndServer(tmpDir: TmpDir) {
    const root = await tmpDir.getTempDir({ prefix: "nsis-install-access-server" })
    const sha512 = createHash("sha512").update(INSTALLER).digest("base64")
    await fsExtra.outputFile(
      path.join(root, "latest.yml"),
      serializeToYaml({ version: "1.1.0", files: [{ url: INSTALLER_NAME, sha512, size: INSTALLER.length }], path: INSTALLER_NAME, sha512, releaseDate: "2024-01-01T00:00:00.000Z" })
    )
    await fsExtra.outputFile(path.join(root, INSTALLER_NAME), INSTALLER)
    const server = await createLocalServer(root)
    const { updater, installFolder } = await createUpdater(tmpDir)
    updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({ provider: "generic", url: server.url })
    const errors: Array<Error> = []
    updater.on("error", (e: Error) => errors.push(e))
    const requested = () => server.requests.map(it => it.pathname)
    return { updater, installFolder, errors, requested, close: () => server.server.close() }
  }

  /** An updater that found the update 1.1.0 of a local update server, and that server. */
  async function updaterWithUpdate(tmpDir: TmpDir) {
    const result = await updaterAndServer(tmpDir)
    result.updater.autoDownload = false
    await result.updater.checkForUpdates()
    return result
  }

  test("false: an update that needs an administrator is rejected before anything is downloaded", config, async ({ expect, tmpDir }) => {
    const { updater, installFolder, errors, requested, close } = await updaterWithUpdate(tmpDir)
    try {
      refuseCreateIn(installFolder, refusal("EACCES"))
      updater.allowAdministratorPrompt = false
      const error = await updater.downloadUpdate().then(
        () => null,
        (e: unknown) => e
      )
      expect(error).toMatchObject({ code: "ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR" })
      const message = error instanceof Error ? error.message : ""
      expect(message).toContain(`The update is not downloaded: the current user cannot create files in ${installFolder} (EACCES)`)
      expect(message).toContain("allowAdministratorPrompt is false")
      expect(message).toContain("come from whoever installed it")
      expect(message.endsWith(DOCS)).toBe(true)
      expect(errors).toEqual([error])
      // the installer was not requested
      expect(requested()).toEqual(["/latest.yml"])
    } finally {
      close()
    }
  })

  test("false: the download that checkForUpdates starts with autoDownload is rejected, after update-available", config, async ({ expect, tmpDir }) => {
    const { updater, installFolder, errors, requested, close } = await updaterAndServer(tmpDir)
    try {
      refuseCreateIn(installFolder, refusal("EACCES"))
      updater.allowAdministratorPrompt = false
      expect(updater.autoDownload).toBe(true)
      const events: Array<string> = []
      updater.on("update-available", () => events.push("update-available"))
      updater.on("error", (e: Error & { code?: string }) => events.push(`error ${e.code}`))
      const result = await updater.checkForUpdates()
      expect(result?.isUpdateAvailable).toBe(true)
      const downloadPromise = result?.downloadPromise
      expect(downloadPromise).not.toBeNull()
      const error = await downloadPromise?.then(
        () => null,
        (e: unknown) => e
      )
      expect(error).toMatchObject({ code: "ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR" })
      expect(events).toEqual(["update-available", "error ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR"])
      expect(errors).toEqual([error])
      // the installer was not requested
      expect(requested()).toEqual(["/latest.yml"])
    } finally {
      close()
    }
  })

  test("false: an update of an install folder the user can write to is downloaded", config, async ({ expect, tmpDir }) => {
    const { updater, installFolder, errors, requested, close } = await updaterWithUpdate(tmpDir)
    try {
      vi.spyOn(fs, "openSync")
      updater.allowAdministratorPrompt = false
      const { updateFile } = await updater.downloadUpdate()
      expect(await fsExtra.readFile(updateFile)).toEqual(INSTALLER)
      expect(errors).toEqual([])
      expect(requested()).toContain(`/${INSTALLER_NAME}`)
      // it was asked, and the file created to find out is removed
      expect(createdIn(installFolder)).toHaveLength(1)
      expect(await fsExtra.readdir(installFolder)).toEqual(["TestApp.exe"])
    } finally {
      close()
    }
  })

  test("true, the default: an update that needs an administrator is downloaded, and the install folder is not written to", config, async ({ expect, tmpDir }) => {
    const { updater, installFolder, errors, requested, close } = await updaterWithUpdate(tmpDir)
    try {
      refuseCreateIn(installFolder, refusal("EACCES"))
      expect(updater.allowAdministratorPrompt).toBe(true)
      const { updateFile } = await updater.downloadUpdate()
      expect(await fsExtra.readFile(updateFile)).toEqual(INSTALLER)
      expect(errors).toEqual([])
      expect(requested()).toContain(`/${INSTALLER_NAME}`)
      expect(createdIn(installFolder)).toEqual([])
    } finally {
      close()
    }
  })
})

// An update that was downloaded before allowAdministratorPrompt was turned off, or before the install folder stopped being writable:
// every install starts the installer in NsisUpdater.startInstaller, which refuses it like an installer that fails to start. Here the
// install on quit (doInstall) and quitAndInstall; the install at launch and installPendingUpdateIfAvailable are in installOnNextLaunchTest.
describe("NsisUpdater.allowAdministratorPrompt, install of a downloaded update", () => {
  /** Installs a downloaded update: `result` is what the install returned, `quit` counts the app quits that followed. */
  async function install(tmpDir: TmpDir, trigger: "install on quit" | "quitAndInstall", options: { allowAdministratorPrompt: boolean; refused: boolean }) {
    const { updater, installFolder } = await createUpdater(tmpDir)
    const installerPath = path.join(await tmpDir.getTempDir({ prefix: "nsis-install-access-pending" }), "TestApp Setup 1.1.0.exe")
    Object.defineProperty(updater, "installerPath", { get: () => installerPath })
    Reflect.set(updater, "downloadedUpdateHelper", {
      downloadedFileInfo: { isAdminRightsRequired: false },
      packageFile: null,
      verifyDownloadedFilesSync: () => null,
      clearSync: () => {},
      updateInfoAndProvider: { info: { version: "1.1.0" } },
    })
    const errors: Array<Error> = []
    updater.on("error", (e: Error) => errors.push(e))
    const internals = updater as unknown as {
      spawnLog: (file: string, args: Array<string>) => Promise<boolean>
      doInstall: (options: object) => boolean
      doInstallAsync: (options: object) => Promise<boolean>
      verifySignature: () => Promise<unknown>
      app: { quit: () => void }
    }
    const spawnLog = vi.spyOn(internals, "spawnLog").mockResolvedValue(true)
    const quit = vi.spyOn(internals.app, "quit")
    if (options.refused) {
      refuseCreateIn(installFolder, refusal("EACCES"))
    } else {
      vi.spyOn(fs, "openSync")
    }
    updater.allowAdministratorPrompt = options.allowAdministratorPrompt

    let result: unknown
    if (trigger === "quitAndInstall") {
      updater.cancelQuitOnInstallFailure = true
      // once the install succeeded, quitAndInstall emits before-quit-for-update on Electron's autoUpdater, then quits
      const moduleInternals = Module as unknown as { _load: (request: string, ...rest: Array<unknown>) => unknown }
      const load = moduleInternals._load
      vi.spyOn(moduleInternals, "_load").mockImplementation(function (this: unknown, request: string, ...rest: Array<unknown>) {
        return request === "electron" ? { autoUpdater: new EventEmitter() } : load.call(this, request, ...rest)
      })
      // the test installer is not signed: the signature verified again before the start passes
      vi.spyOn(internals, "verifySignature").mockResolvedValue({ response: "success" })
      const doInstallAsync = vi.spyOn(internals, "doInstallAsync")
      updater.quitAndInstall({ isSilent: true })
      result = await doInstallAsync.mock.results[0]?.value
    } else {
      result = internals.doInstall({ isSilent: true, isForceRunAfter: false, isAdminRightsRequired: false })
    }
    // quitAndInstall quits from a later tick
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    return { result, errors, spawnLog, quit, installerPath, installFolder }
  }

  for (const trigger of ["install on quit", "quitAndInstall"] as const) {
    test(`false: ${trigger} does not start the installer of an update that needs an administrator`, config, async ({ expect, tmpDir }) => {
      const { result, errors, spawnLog, quit, installFolder } = await install(tmpDir, trigger, { allowAdministratorPrompt: false, refused: true })
      expect(result).toBe(false)
      // neither the installer nor elevate.exe
      expect(spawnLog).not.toHaveBeenCalled()
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ code: "ERR_UPDATER_NSIS_INSTALL_NEEDS_ADMINISTRATOR" })
      expect(errors[0].message).toContain(`The downloaded update is not installed: the current user cannot create files in ${installFolder} (EACCES)`)
      expect(errors[0].message.endsWith(DOCS)).toBe(true)
      // the app keeps running
      expect(quit).not.toHaveBeenCalled()
    })

    test(`false: ${trigger} starts the installer where the user can write to the install folder`, config, async ({ expect, tmpDir }) => {
      const { result, errors, spawnLog, installerPath, installFolder } = await install(tmpDir, trigger, { allowAdministratorPrompt: false, refused: false })
      expect(result).toBe(true)
      expect(errors).toEqual([])
      expect(spawnLog).toHaveBeenCalledWith(installerPath, ["--updated", "/S"])
      expect(createdIn(installFolder)).toHaveLength(1)
    })

    test(`true, the default: ${trigger} starts the installer, and the install folder is not written to`, config, async ({ expect, tmpDir }) => {
      const { result, errors, spawnLog, installerPath, installFolder } = await install(tmpDir, trigger, { allowAdministratorPrompt: true, refused: true })
      expect(result).toBe(true)
      expect(errors).toEqual([])
      expect(spawnLog).toHaveBeenCalledWith(installerPath, ["--updated", "/S"])
      expect(createdIn(installFolder)).toEqual([])
    })
  }
})
