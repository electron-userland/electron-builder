import * as path from "path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AppImageUpdater, DebUpdater } from "electron-updater"
import type { AppAdapter } from "electron-updater/out/AppAdapter"
import type { InstallOptions } from "electron-updater/out/BaseUpdater"
import { TmpDir } from "builder-util"
import { outputFile, pathExists, readFile } from "fs-extra"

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
  const tmpDir = new TmpDir("appimage-install-test")

  afterEach(async () => {
    vi.unstubAllEnvs()
    await tmpDir.cleanup()
  })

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
    vi.spyOn(updater as any, "spawnLog").mockResolvedValue(true)
    return { appImageFile, installerPath, updater, install: () => (updater as any).doInstall({ ...installOpts, isForceRunAfter: true }) }
  }

  it("replaces the AppImage without a PATH lookup", async () => {
    const dir = await tmpDir.createTempDir()
    const { appImageFile, installerPath, install } = await setup(dir, true)
    expect(install()).toBe(true)
    expect(await readFile(appImageFile, "utf8")).toBe("new")
    expect(await pathExists(installerPath)).toBe(false)
    expect(await pathExists(path.join(dir, ".TestApp.AppImage.update"))).toBe(false)
  })

  it("installs a versioned AppImage under the new version's name", async () => {
    const dir = await tmpDir.createTempDir()
    const { appImageFile, updater, install } = await setup(dir, true, "TestApp-1.0.0.AppImage")
    const renamed = vi.fn()
    updater.on("appimage-filename-updated", renamed)
    expect(install()).toBe(true)
    const newFile = path.join(dir, "TestApp-2.0.0.AppImage")
    expect(await readFile(newFile, "utf8")).toBe("new")
    expect(await pathExists(appImageFile)).toBe(false)
    expect(renamed).toHaveBeenCalledWith(newFile)
  })

  it("keeps the installed AppImage when the swap fails", async () => {
    const { appImageFile, install } = await setup(await tmpDir.createTempDir(), false)
    expect(install).toThrow()
    expect(await readFile(appImageFile, "utf8")).toBe("old")
  })
})
