import { serializeToYaml } from "builder-util"
import { GenericServerOptions } from "builder-util-runtime"
import { MacUpdater } from "electron-updater"
import { EventEmitter } from "events"
import * as fs from "fs"
import fsExtra from "fs-extra"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { afterEach, describe, test, vi } from "vitest"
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
  accessSync.mockReset()
  accessSync.mockImplementation(real.accessSync)
})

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

  test("a bundle and a folder the user can write to are writable", ({ expect }) => {
    expect(MacUpdater.installAccessOf(bundle, { access: accessRefusing({}) })).toEqual({ bundlePath: bundle, status: "writable", reason: null })
  })

  test.for(["EACCES", "EPERM"])("a bundle the user cannot write to (%s) needs an administrator", (code, { expect }) => {
    const access = MacUpdater.installAccessOf(bundle, { access: accessRefusing({ [bundle]: code }) })
    expect(access.status).toBe("administrator-required")
    expect(access.reason).toBe("the current user cannot write to /Applications/Test.app")
  })

  test.for(["EACCES", "EPERM", "EROFS"])("a folder the user cannot write to (%s) needs an administrator", (code, { expect }) => {
    const access = MacUpdater.installAccessOf(bundle, { access: accessRefusing({ "/Applications": code }) })
    expect(access.status).toBe("administrator-required")
    expect(access.reason).toBe("the current user cannot write to /Applications, the folder of the app")
  })

  test("the folder is not asked about with ignoreParent", ({ expect }) => {
    expect(MacUpdater.installAccessOf(bundle, { ignoreParent: true, access: accessRefusing({ "/Applications": "EACCES" }) }).status).toBe("writable")
    // the bundle still is
    expect(MacUpdater.installAccessOf(bundle, { ignoreParent: true, access: accessRefusing({ [bundle]: "EACCES" }) }).status).toBe("administrator-required")
  })

  test("a bundle on a read-only volume cannot be updated, whatever its folder", ({ expect }) => {
    for (const ignoreParent of [false, true]) {
      const access = MacUpdater.installAccessOf("/Volumes/Test 1.0.0/Test.app", {
        ignoreParent,
        access: accessRefusing({ "/Volumes/Test 1.0.0/Test.app": "EROFS", "/Volumes/Test 1.0.0": "EROFS" }),
      })
      expect(access).toEqual({ bundlePath: "/Volumes/Test 1.0.0/Test.app", status: "read-only-volume", reason: "/Volumes/Test 1.0.0/Test.app is on a read-only volume" })
    }
  })

  // as Squirrel.Mac does: it then installs without asking, and reports what stops it
  test("an answer that cannot be had counts as writable", ({ expect }) => {
    expect(MacUpdater.installAccessOf(bundle, { access: accessRefusing({ [bundle]: "ENOENT", "/Applications": "EIO" }) }).status).toBe("writable")
    // an error without a code
    const throwing = () => {
      throw new Error("access failed")
    }
    expect(MacUpdater.installAccessOf(bundle, { access: throwing }).status).toBe("writable")
  })

  test("asks the file system by default", async ({ expect, tmpDir }) => {
    const root = await tmpDir.getTempDir({ prefix: "mac-install-access" })
    const appBundle = path.join(root, "Test.app")
    await fsExtra.mkdirp(appBundle)
    accessSync.mockImplementation(accessRefusing({ [root]: "EACCES" }))
    expect(MacUpdater.installAccessOf(appBundle).status).toBe("administrator-required")
    expect(accessSync).toHaveBeenCalledWith(appBundle, fs.constants.W_OK)
  })
})

type TestUpdater = { updater: MacUpdater; bundle: string; folder: string }

/** A MacUpdater whose process runs from `<tmp>/Applications/Test.app`, with `electron` replaced by `electronModule`. */
async function createUpdater(tmpDir: TmpDir, electronModule: Record<string, unknown> = {}): Promise<TestUpdater> {
  mockForNodeRequire("electron", { autoUpdater: new EventEmitter(), ...electronModule })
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
  return { updater, bundle, folder }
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

  test("is about the bundle that a symlink to the app leads to", async ({ expect, tmpDir }) => {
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

  test("the folder does not count with the SquirrelMacEnableDirectContentsWrite user default", async ({ expect, tmpDir }) => {
    const getUserDefault = vi.fn((key: string, type: string): unknown => key === "SquirrelMacEnableDirectContentsWrite" && type === "boolean")
    const { updater, folder } = await createUpdater(tmpDir, { systemPreferences: { getUserDefault } })
    accessSync.mockImplementation(accessRefusing({ [folder]: "EACCES" }))
    expect(updater.installAccess().status).toBe("writable")

    getUserDefault.mockReturnValue(false)
    expect(updater.installAccess().status).toBe("administrator-required")

    // a user default that cannot be read leaves the rule as it is
    getUserDefault.mockImplementation(() => {
      throw new Error("no user defaults")
    })
    expect(updater.installAccess().status).toBe("administrator-required")
  })
})

const ZIP_FILE = "Test-1.1.0-mac.zip"

/**
 * Checks for an update on a feed with `files` and downloads it. Without a zip among them the download ends with
 * `ERR_UPDATER_ZIP_FILE_NOT_FOUND` once the install access let it start.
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
  // the timeouts: without its guard, such a download waits for Squirrel.Mac to fetch the update
  test("nothing is downloaded for a bundle on a read-only volume", { timeout: 20_000 }, async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    accessSync.mockImplementation(accessRefusing({ [testUpdater.bundle]: "EROFS" }))
    const { rejection, errors, requested } = await download(tmpDir, testUpdater, [ZIP_FILE])
    expect(rejection?.code).toBe("ERR_UPDATER_MAC_READ_ONLY_VOLUME")
    expect(rejection?.message).toContain(`${testUpdater.bundle} is on a read-only volume`)
    expect(rejection?.message).toContain("Move the app to the Applications folder")
    expect(rejection?.message).toMatch(/https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#macos-read-only-volume$/)
    expect(errors).toEqual([rejection])
    expect(requested).toEqual(["/latest-mac.yml"])
  })

  test("an install that needs an administrator is downloaded by default", async ({ expect, tmpDir }) => {
    const testUpdater = await createUpdater(tmpDir)
    accessSync.mockImplementation(accessRefusing({ [testUpdater.bundle]: "EACCES" }))
    expect(testUpdater.updater.allowAdministratorPrompt).toBe(true)
    const { rejection } = await download(tmpDir, testUpdater, ["Test-1.1.0.dmg"])
    expect(rejection?.code).toBe("ERR_UPDATER_ZIP_FILE_NOT_FOUND")
  })

  test("with allowAdministratorPrompt false, nothing is downloaded for an install that needs an administrator", { timeout: 20_000 }, async ({ expect, tmpDir }) => {
    const nativeUpdater = Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn() })
    const testUpdater = await createUpdater(tmpDir, { autoUpdater: nativeUpdater })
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
