import { serializeToYaml } from "builder-util"
import { GenericServerOptions } from "builder-util-runtime"
import { MacUpdater } from "electron-updater"
import { EventEmitter } from "events"
import * as fs from "fs"
import fsExtra from "fs-extra"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { afterEach, describe, type Mock, test, vi } from "vitest"
import { mockForNodeRequire } from "vitest-mock-commonjs"
import { createLocalServer } from "../helpers/launchAppCrossPlatform.js"
import { createTestAppAdapter, tuneTestUpdater, writeUpdateConfig } from "../helpers/updaterTestUtil.js"

// Squirrel.Mac installs an update without a prompt only when the current user can write to the app bundle and to its folder; otherwise it
// asks for an administrator's name and password, and on a read-only volume it installs nothing. MacUpdater.installAccess() tells which
// applies, from access(2) alone. The tests may run as root, which may write anywhere, so what access(2) answers is replaced here.
const { accessSync, real } = vi.hoisted(() => ({ accessSync: vi.fn(), real: { accessSync: (_path: string, _mode?: number): void => undefined } }))
vi.mock("fs", async importOriginal => {
  const original = await importOriginal<typeof import("fs")>()
  real.accessSync = original.accessSync
  accessSync.mockImplementation(real.accessSync)
  return { ...original, accessSync }
})

const realExecPath = Object.getOwnPropertyDescriptor(process, "execPath")
afterEach(() => {
  if (realExecPath != null) {
    Object.defineProperty(process, "execPath", realExecPath)
  }
  Reflect.deleteProperty(process.versions, "electron")
  accessSync.mockReset()
  accessSync.mockImplementation(real.accessSync)
})

function runningElectron(version: string) {
  Object.defineProperty(process.versions, "electron", { value: version, configurable: true })
}

function refuse(code: string) {
  return Object.assign(new Error(`${code}: access refused`), { code })
}

/** An `access` that refuses to write to each of `refusals` with its error code. */
function accessRefusing(refusals: Record<string, string>) {
  return (target: string, mode: number) => {
    if (mode !== fs.constants.W_OK) {
      throw new Error(`unexpected mode ${mode}`)
    }
    const code = refusals[target]
    if (code != null) {
      throw refuse(code)
    }
  }
}

describe("MacUpdater.installAccessOf", () => {
  const bundle = "/Applications/Test.app"

  /** What `installAccessOf` answers when the file system answers with `access`. */
  function installAccessOf(bundlePath: string, access: (target: string, mode: number) => void, ignoreParent = false) {
    accessSync.mockImplementation(access)
    return MacUpdater.installAccessOf(bundlePath, { ignoreParent })
  }

  test("a bundle and a folder the user can write to are writable", ({ expect }) => {
    expect(installAccessOf(bundle, accessRefusing({}))).toEqual({ bundlePath: bundle, status: "writable", reason: null })
  })

  test.for(["EACCES", "EPERM"])("a bundle the user cannot write to (%s) needs an administrator", (code, { expect }) => {
    const access = installAccessOf(bundle, accessRefusing({ [bundle]: code }))
    expect(access.status).toBe("administrator-required")
    expect(access.reason).toBe("the current user cannot write to /Applications/Test.app")
  })

  test.for(["EACCES", "EPERM", "EROFS"])("a folder the user cannot write to (%s) needs an administrator", (code, { expect }) => {
    const access = installAccessOf(bundle, accessRefusing({ "/Applications": code }))
    expect(access.status).toBe("administrator-required")
    expect(access.reason).toBe("the current user cannot write to /Applications, the folder of the app")
  })

  test("the folder is not asked about with ignoreParent", ({ expect }) => {
    expect(installAccessOf(bundle, accessRefusing({ "/Applications": "EACCES" }), true).status).toBe("writable")
    // the bundle still is
    expect(installAccessOf(bundle, accessRefusing({ [bundle]: "EACCES" }), true).status).toBe("administrator-required")
  })

  test("a bundle on a read-only volume cannot be updated, whatever its folder", ({ expect }) => {
    for (const ignoreParent of [false, true]) {
      const access = installAccessOf("/Volumes/Test 1.0.0/Test.app", accessRefusing({ "/Volumes/Test 1.0.0/Test.app": "EROFS", "/Volumes/Test 1.0.0": "EROFS" }), ignoreParent)
      expect(access).toEqual({ bundlePath: "/Volumes/Test 1.0.0/Test.app", status: "read-only-volume", reason: "/Volumes/Test 1.0.0/Test.app is on a read-only volume" })
    }
  })

  // as Squirrel.Mac does: it then installs without asking, and reports what stops it
  test("an answer that cannot be had counts as writable", ({ expect }) => {
    expect(installAccessOf(bundle, accessRefusing({ [bundle]: "ENOENT", "/Applications": "EIO" })).status).toBe("writable")
    // an error without a code
    const throwing = () => {
      throw new Error("access failed")
    }
    expect(installAccessOf(bundle, throwing).status).toBe("writable")
  })

  test("asks the file system", async ({ expect, tmpDir }) => {
    const root = await tmpDir.getTempDir({ prefix: "mac-install-access" })
    const appBundle = path.join(root, "Test.app")
    await fsExtra.mkdirp(appBundle)
    accessSync.mockImplementation(accessRefusing({ [root]: "EACCES" }))
    expect(MacUpdater.installAccessOf(appBundle).status).toBe("administrator-required")
    expect(accessSync).toHaveBeenCalledWith(appBundle, fs.constants.W_OK)
  })

  test("takes the path as given, a symlink in it is not resolved", ({ expect }) => {
    expect(installAccessOf("/Applications/../Applications/Test.app", accessRefusing({})).bundlePath).toBe("/Applications/../Applications/Test.app")
  })
})

type NativeUpdater = EventEmitter & { setFeedURL: Mock; checkForUpdates: Mock }
type TestUpdater = { updater: MacUpdater; bundle: string; folder: string; nativeUpdater: NativeUpdater }

/** A MacUpdater whose process runs from `<tmp>/Applications/Test.app`, with `electron` replaced by a native updater and `electronModule`. */
async function createUpdater(tmpDir: TmpDir, electronModule: Record<string, unknown> = {}): Promise<TestUpdater> {
  const nativeUpdater: NativeUpdater = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn() })
  mockForNodeRequire("electron", { autoUpdater: nativeUpdater, ...electronModule })
  // realpath: the temp dir is behind a symlink on macOS
  const tempDir = await tmpDir.getTempDir({ prefix: "mac-install-access" })
  await fsExtra.mkdirp(tempDir)
  const root = await fsExtra.realpath(tempDir)
  const folder = path.join(root, "Applications")
  const bundle = path.join(folder, "Test.app")
  const executable = path.join(bundle, "Contents", "MacOS", "Test")
  await fsExtra.outputFile(executable, "")
  Object.defineProperty(process, "execPath", { ...realExecPath, value: executable })
  const updater = new MacUpdater(undefined, await createTestAppAdapter())
  tuneTestUpdater(updater)
  return { updater, bundle, folder, nativeUpdater }
}

describe("MacUpdater.installAccess", () => {
  test("is about the bundle of the running executable", async ({ expect, tmpDir }) => {
    const { updater, bundle, folder } = await createUpdater(tmpDir)
    accessSync.mockClear()
    expect(updater.installAccess()).toEqual({ bundlePath: bundle, status: "writable", reason: null })
    expect(accessSync.mock.calls).toEqual([
      [bundle, fs.constants.W_OK],
      [folder, fs.constants.W_OK],
    ])

    accessSync.mockImplementation(accessRefusing({ [bundle]: "EACCES" }))
    expect(updater.installAccess().status).toBe("administrator-required")
  })

  // MacUpdater does not run on Windows, where a symlink to a directory needs a privilege
  test.skipIf(process.platform === "win32")("is about the bundle that a symlink to the app leads to", async ({ expect, tmpDir }) => {
    const { updater, bundle, folder } = await createUpdater(tmpDir)
    const link = path.join(path.dirname(folder), "Linked.app")
    await fsExtra.symlink(bundle, link)
    Object.defineProperty(process, "execPath", { ...realExecPath, value: path.join(link, "Contents", "MacOS", "Test") })
    // the folder of the symlink is writable, the folder of the bundle is not
    accessSync.mockImplementation(accessRefusing({ [folder]: "EACCES" }))
    expect(updater.installAccess()).toMatchObject({ bundlePath: bundle, status: "administrator-required" })
  })

  test("an executable that cannot be resolved is taken as it is", async ({ expect, tmpDir }) => {
    const { updater, folder } = await createUpdater(tmpDir)
    Object.defineProperty(process, "execPath", { ...realExecPath, value: path.join(folder, "Missing.app", "Contents", "MacOS", "Missing") })
    expect(updater.installAccess()).toEqual({ bundlePath: path.join(folder, "Missing.app"), status: "writable", reason: null })
  })

  test.for(["44.0.0", "44.0.0-alpha.1", "46.1.2"])(
    "the folder does not count with the SquirrelMacEnableDirectContentsWrite user default in Electron %s",
    async (version, { expect, tmpDir }) => {
      const getUserDefault = vi.fn((key: string, type: string): unknown => key === "SquirrelMacEnableDirectContentsWrite" && type === "boolean")
      const { updater, bundle, folder } = await createUpdater(tmpDir, { systemPreferences: { getUserDefault } })
      runningElectron(version)
      accessSync.mockImplementation(accessRefusing({ [folder]: "EACCES" }))
      expect(updater.installAccess().status).toBe("writable")
      // the bundle still does
      accessSync.mockImplementation(accessRefusing({ [bundle]: "EACCES" }))
      expect(updater.installAccess().status).toBe("administrator-required")

      accessSync.mockImplementation(accessRefusing({ [folder]: "EACCES" }))
      getUserDefault.mockReturnValue(false)
      expect(updater.installAccess().status).toBe("administrator-required")

      // a user default that cannot be read leaves the rule as it is
      getUserDefault.mockImplementation(() => {
        throw new Error("no user defaults")
      })
      expect(updater.installAccess().status).toBe("administrator-required")
    }
  )

  // the Squirrel.Mac of Electron 43 and earlier asks for an administrator for such a folder, with the user default as well
  test.for(["43.9.2", "9.4.4", "not a version", null])("the folder counts whatever the user default in Electron %s", async (version, { expect, tmpDir }) => {
    const getUserDefault = vi.fn((): unknown => true)
    const { updater, folder } = await createUpdater(tmpDir, { systemPreferences: { getUserDefault } })
    if (version != null) {
      runningElectron(version)
    }
    accessSync.mockImplementation(accessRefusing({ [folder]: "EACCES" }))
    expect(updater.installAccess().status).toBe("administrator-required")
  })
})

const ZIP_FILE = "Test-1.1.0-mac.zip"

/** The warnings `updater` logs from now on. */
function captureWarnings(updater: MacUpdater): Array<string> {
  const warnings: Array<string> = []
  updater.logger = { info: () => undefined, warn: (message?: unknown) => warnings.push(String(message)), error: () => undefined, debug: () => undefined }
  return warnings
}

/**
 * Checks for an update on a feed with `files` and downloads it. Without a zip among them the download ends with
 * `ERR_UPDATER_ZIP_FILE_NOT_FOUND` once the install access let it start; a zip that got past it is requested and fails its checksum.
 */
async function download(tmpDir: TmpDir, { updater }: TestUpdater, files: Array<string>) {
  const root = await tmpDir.getTempDir({ prefix: "mac-install-access-feed" })
  for (const file of files) {
    await fsExtra.outputFile(path.join(root, file), "update")
  }
  await fsExtra.outputFile(
    path.join(root, "latest-mac.yml"),
    serializeToYaml({ version: "1.1.0", files: files.map(url => ({ url, sha512: "abc", size: 6 })), releaseDate: "2024-01-01T00:00:00.000Z" })
  )
  const requested: Array<string> = []
  const { server, port } = await createLocalServer(root, "127.0.0.1", url => requested.push(new URL(url, "http://localhost").pathname))
  const errors: Array<Error & { code?: string }> = []
  updater.on("error", e => errors.push(e))
  try {
    updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({ provider: "generic", url: `http://127.0.0.1:${port}` })
    updater._testOnlyOptions!.platform = "darwin"
    // the download settles once the update is ready for Squirrel.Mac, without waiting for it to fetch the update
    updater.autoInstallEvent = "manual"
    const updateCheckResult = await updater.checkForUpdates()
    const rejection: (Error & { code?: string }) | null = await updateCheckResult!.downloadPromise!.then(
      () => null,
      (e: Error & { code?: string }) => e
    )
    return { rejection, errors, requested }
  } finally {
    server.close()
  }
}

describe("MacUpdater download and install access", () => {
  test("nothing is downloaded for a bundle on a read-only volume", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    accessSync.mockImplementation(accessRefusing({ [testUpdater.bundle]: "EROFS" }))
    const { rejection, errors, requested } = await download(tmpDir, testUpdater, [ZIP_FILE])
    expect(rejection?.code).toBe("ERR_UPDATER_MAC_READ_ONLY_VOLUME")
    expect(rejection?.message).toContain(`${testUpdater.bundle} is on a read-only volume`)
    expect(rejection?.message).toContain(
      "Move the app out of the disk image or the Downloads folder (to /Applications, or to ~/Applications for a user who is not an administrator)"
    )
    expect(rejection?.message).toMatch(/https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#macos-read-only-volume$/)
    expect(errors).toEqual([rejection])
    expect(requested).toEqual(["/latest-mac.yml"])
    expect(testUpdater.nativeUpdater.setFeedURL).not.toHaveBeenCalled()
  })

  test("an install that needs an administrator is downloaded by default, with one warning per updater", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    const warnings = captureWarnings(testUpdater.updater)
    accessSync.mockImplementation(accessRefusing({ [testUpdater.bundle]: "EACCES" }))
    expect(testUpdater.updater.allowAdministratorPrompt).toBe(true)
    for (let i = 0; i < 2; i++) {
      const { rejection } = await download(tmpDir, testUpdater, ["Test-1.1.0.dmg"])
      expect(rejection?.code).toBe("ERR_UPDATER_ZIP_FILE_NOT_FOUND")
    }
    const aboutAdministrator = warnings.filter(it => it.includes("needs an administrator"))
    expect(aboutAdministrator).toHaveLength(1)
    expect(aboutAdministrator[0]).toContain(`The update of ${testUpdater.bundle} needs an administrator: the current user cannot write to ${testUpdater.bundle}`)
    expect(aboutAdministrator[0]).toContain("allowAdministratorPrompt = false")
    expect(aboutAdministrator[0]).toMatch(/https:\/\/www\.electron\.build\/docs\/features\/auto-update#macos-install-access$/)
  })

  test("an install the user can replace is downloaded without a warning about an administrator", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    const warnings = captureWarnings(testUpdater.updater)
    accessSync.mockImplementation(accessRefusing({}))
    const { rejection } = await download(tmpDir, testUpdater, ["Test-1.1.0.dmg"])
    expect(rejection?.code).toBe("ERR_UPDATER_ZIP_FILE_NOT_FOUND")
    expect(warnings.filter(it => it.includes("administrator"))).toEqual([])
  })

  test("with allowAdministratorPrompt false, nothing is downloaded for an install that needs an administrator", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    const nativeUpdater = testUpdater.nativeUpdater
    testUpdater.updater.allowAdministratorPrompt = false
    accessSync.mockImplementation(accessRefusing({ [testUpdater.folder]: "EACCES" }))
    const { rejection, errors, requested } = await download(tmpDir, testUpdater, [ZIP_FILE])
    expect(rejection?.code).toBe("ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR")
    expect(rejection?.message).toContain(`the current user cannot write to ${testUpdater.folder}, the folder of the app`)
    expect(rejection?.message).toContain(`Updates for this install of ${testUpdater.bundle} come from whoever installed it`)
    expect(rejection?.message).toMatch(/https:\/\/www\.electron\.build\/docs\/features\/auto-update#macos-install-access$/)
    expect(errors).toEqual([rejection])
    expect(requested).toEqual(["/latest-mac.yml"])
    // Squirrel.Mac shows the prompt once it is handed an update
    expect(nativeUpdater.setFeedURL).not.toHaveBeenCalled()
    expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
  })

  test("allowAdministratorPrompt false leaves an install the user can replace alone", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    testUpdater.updater.allowAdministratorPrompt = false
    const { rejection } = await download(tmpDir, testUpdater, ["Test-1.1.0.dmg"])
    expect(rejection?.code).toBe("ERR_UPDATER_ZIP_FILE_NOT_FOUND")
  })
})
