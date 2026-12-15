import { serializeToYaml } from "builder-util"
import { GenericServerOptions } from "builder-util-runtime"
import { NsisUpdater } from "electron-updater"
import { createHash } from "crypto"
import fs from "fs"
import fsExtra from "fs-extra"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { afterEach, describe, test, vi } from "vitest"
import { createLocalServer } from "../helpers/launchAppCrossPlatform.js"
import { createNsisUpdater, writeUpdateConfig } from "../helpers/updaterTestUtil.js"

// The installer of an update needs elevation (a User Account Control prompt) when the current user cannot write to the install folder of
// the app. NsisUpdater.installAccess() tells, by creating and removing a file there (Node's fs.access does not read Windows ACLs), and
// allowAdministratorPrompt = false makes a download fail instead. The tests may run as root, which may write anywhere, so the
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

  // no prompt is shown where it is not known that none is needed
  test.for([
    ["an error with another code", refusal("EBUSY"), "(EBUSY: EBUSY: open refused)"],
    ["an error without a code", new Error("open failed"), "(undefined: open failed)"],
    ["something that is not an error", "open failed", "(undefined: open failed)"],
  ] as const)("does not throw when it cannot be told (%s): an administrator is required", async ([, error, detail], { expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    refuseCreateIn(installFolder, error)
    expect(updater.installAccess()).toEqual({
      installDirectory: installFolder,
      status: "administrator-required",
      reason: `it cannot be told whether the current user can create files in ${installFolder} ${detail}`,
    })
  })

  // asked of the file system itself, nothing is replaced
  test("an install folder that is missing (ENOENT) cannot be told", async ({ expect, tmpDir }) => {
    const { updater, installFolder } = await createUpdater(tmpDir)
    await fsExtra.remove(installFolder)
    const access = updater.installAccess()
    expect(access.status).toBe("administrator-required")
    expect(access.reason).toContain(`it cannot be told whether the current user can create files in ${installFolder} (ENOENT: `)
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

describe("NsisUpdater.allowAdministratorPrompt", () => {
  const INSTALLER = Buffer.from("electron-builder install access test installer payload, not a real executable")
  const INSTALLER_NAME = "TestApp Setup 1.1.0.exe"

  /** An updater that found the update 1.1.0 of a local update server, and that server. */
  async function updaterWithUpdate(tmpDir: TmpDir) {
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
    updater.autoDownload = false
    const errors: Array<Error> = []
    updater.on("error", (e: Error) => errors.push(e))
    await updater.checkForUpdates()
    const requested = () => server.requests.map(it => it.pathname)
    return { updater, installFolder, errors, requested, close: () => server.server.close() }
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
      expect(message).toContain(`the current user cannot create files in ${installFolder} (EACCES)`)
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
