import { CancellationToken, type UpdateInfo } from "builder-util-runtime"
import type { TmpDir } from "temp-file"
import { DebUpdater, NoOpLogger, type DownloadExecutorResult } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { AppUpdater, type DownloadExecutorTask } from "electron-updater/src/AppUpdater"
import { DownloadedUpdateHelper } from "electron-updater/src/DownloadedUpdateHelper"
import { outputFile } from "fs-extra"
import * as path from "path"
import { describe, expect, test, vi } from "vitest"

/**
 * v26 call shapes must keep working for one major, and must say so. TypeScript rejects all three at
 * compile time, but plain JavaScript callers get no signal at all without these shims — which is the
 * dangerous case, since electron-updater runs inside a shipped desktop app.
 */

function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

// a DebUpdater stands in for every updater: the accessor and the normalizer are AppUpdater's
async function createDebUpdater(tmpDir: TmpDir) {
  const userDataPath = await tmpDir.getTempDir({ prefix: "updater-legacy-shims" })
  const app: AppAdapter = {
    name: "TestApp",
    version: "1.0.0",
    isPackaged: true,
    appUpdateConfigPath: path.join(userDataPath, "app-update.yml"),
    userDataPath,
    baseCachePath: userDataPath,
    whenReady: () => Promise.resolve(),
    relaunch: () => {},
    quit: () => {},
    onQuit: () => {},
  }
  const logger = createLogger()
  const updater = new DebUpdater(null, app)
  updater.logger = logger
  const warnings = (fragment: string) => logger.warn.mock.calls.map(it => String(it[0])).filter(it => it.includes(fragment))
  return { updater, warnings }
}

describe("autoInstallOnAppQuit shim", () => {
  const REMOVED = "autoInstallOnAppQuit was removed in electron-updater 7"

  test("each assignment maps to autoInstallEvent, and the first one warns once per updater instance", async ({ tmpDir }) => {
    const { updater, warnings } = await createDebUpdater(tmpDir)
    updater.autoInstallOnAppQuit = false
    // Without the shim this assignment is a no-op and the app installs on quit anyway —
    // the exact opposite of what the caller asked for.
    expect(updater.autoInstallEvent).toBe("manual")
    updater.autoInstallOnAppQuit = true
    expect(updater.autoInstallEvent).toBe("onQuit")
    updater.autoInstallOnAppQuit = false
    expect(updater.autoInstallEvent).toBe("manual")

    expect(warnings(REMOVED)).toHaveLength(1)
    expect(warnings(REMOVED)[0]).toContain('Mapping autoInstallOnAppQuit = false to autoInstallEvent = "manual"')
    expect(warnings(REMOVED)[0]).toContain("https://www.electron.build/docs/migration/v27-runtime-changes#autoinstallevent-replaces-autoinstallonappquit")

    const other = await createDebUpdater(tmpDir)
    other.updater.autoInstallOnAppQuit = true
    expect(other.warnings(REMOVED)).toHaveLength(1)
  })

  test("the getter reflects autoInstallEvent and does not warn", async ({ tmpDir }) => {
    const { updater, warnings } = await createDebUpdater(tmpDir)
    expect(updater.autoInstallOnAppQuit).toBe(true)
    updater.autoInstallEvent = "onNextLaunch"
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(warnings(REMOVED)).toEqual([])
  })
})

describe("AppUpdater source contract", () => {
  // The shims live on AppUpdater/BaseUpdater/MacUpdater; assert they are wired rather than
  // constructing a real updater, which needs a live Electron app object.
  const read = async (file: string) => {
    const { promises: fs } = await import("fs")
    const path = await import("path")
    return fs.readFile(path.join(__dirname, "..", "..", "packages", "electron-updater", "src", file), "utf8")
  }

  test("AppUpdater declares the autoInstallOnAppQuit accessor pair", async () => {
    const source = await read("AppUpdater.ts")
    expect(source).toContain("get autoInstallOnAppQuit()")
    expect(source).toContain("set autoInstallOnAppQuit(")
    expect(source).toContain("removed in electron-updater 8")
  })

  test("AppUpdater declares the positional quitAndInstall normalizer", async () => {
    const source = await read("AppUpdater.ts")
    expect(source).toContain("normalizeQuitAndInstallOptions")
    expect(source).toContain("quitandinstall-takes-an-options-object")
  })

  test.each(["BaseUpdater.ts", "MacUpdater.ts"])("%s routes quitAndInstall through the normalizer", async file => {
    const source = await read(file)
    expect(source).toMatch(/quitAndInstall\(options: QuitAndInstallOptions \| boolean = \{\}, legacyIsForceRunAfter\?: boolean\)/)
    expect(source).toContain("this.normalizeQuitAndInstallOptions(options, legacyIsForceRunAfter)")
  })

  test("downloadUpdate results carry the legacy array shim", async () => {
    const source = await read("AppUpdater.ts")
    expect(source).toContain("withLegacyArrayCompat")
    expect(source).toContain("Symbol.iterator")
    expect(source).toContain("removed in electron-updater 8")
  })
})

describe("the downloadUpdate() result read as the v26 array", () => {
  const info: UpdateInfo = {
    version: "2.0.0",
    files: [{ url: "App-2.0.0.deb", sha512: "hash", size: 100 }],
    path: "App-2.0.0.deb",
    sha512: "hash",
    releaseDate: "2026-01-01T00:00:00.000Z",
  }

  // runs AppUpdater's executeDownload, which resolves every download with the result, on a task that writes the file without a request
  async function download(tmpDir: TmpDir, options: { webInstaller?: boolean; logger?: ReturnType<typeof createLogger> } = {}) {
    const cacheDir = await tmpDir.getTempDir({ prefix: "updater-legacy-array" })
    const app: AppAdapter = {
      name: "TestApp",
      version: "1.0.0",
      isPackaged: true,
      appUpdateConfigPath: path.join(cacheDir, "app-update.yml"),
      userDataPath: cacheDir,
      baseCachePath: cacheDir,
      whenReady: () => Promise.resolve(),
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    }
    const updater = new DebUpdater(null, app)
    updater.logger = options.logger ?? null
    // set directly, so that getOrCreateDownloadHelper does not read app-update.yml
    ;(updater as any).downloadedUpdateHelper = new DownloadedUpdateHelper(cacheDir, new NoOpLogger())
    const taskOptions: DownloadExecutorTask = {
      fileExtension: "deb",
      fileInfo: {
        url: new URL("https://feed.example.com/App-2.0.0.deb"),
        info: { url: "App-2.0.0.deb", sha512: "hash", size: 100 },
        ...(options.webInstaller === true ? { packageInfo: { path: "https://feed.example.com/App-2.0.0-x64.nsis.7z", sha512: "package-hash" } } : {}),
      },
      downloadUpdateOptions: {
        // the download is on the feed's origin: no crossOriginHeaders is asked
        updateInfoAndProvider: { info, provider: { feedBaseUrl: new URL("https://feed.example.com/") } as any },
        requestHeaders: {},
        cancellationToken: new CancellationToken(),
      },
      task: destinationFile => outputFile(destinationFile, "update"),
      done: () => Promise.resolve(),
    }
    // AppUpdater's implementation: BaseUpdater.executeDownload would replace `done`
    const execute = (): Promise<DownloadExecutorResult> => (AppUpdater.prototype as any).executeDownload.call(updater, taskOptions)
    const result = await execute()
    return { result, execute, pendingDir: path.join(cacheDir, "pending") }
  }

  test("reading the result as an array warns once per updater instance; reading the object does not warn", async ({ tmpDir }) => {
    const REMOVED = "downloadUpdate() resolves with a DownloadExecutorResult object in electron-updater 7, not an array"
    const warnings = (logger: ReturnType<typeof createLogger>) => logger.warn.mock.calls.map(it => String(it[0])).filter(it => it.includes(REMOVED))
    const logger = createLogger()
    const { result, execute } = await download(tmpDir, { webInstaller: true, logger })

    const { updateFile, packageFile } = result
    expect([updateFile, packageFile].every(it => typeof it === "string")).toBe(true)
    expect(warnings(logger)).toEqual([])

    const files: any = result
    void files[0]
    void files[1]
    void [...files]
    // a later download of the same updater
    const [again] = (await execute()) as any
    expect(again).toBe(updateFile)
    expect(warnings(logger)).toHaveLength(1)
    expect(warnings(logger)[0]).toContain("https://www.electron.build/docs/migration/v27-runtime-changes#downloadupdate-resolves-with-a-downloadexecutorresult-object")

    const otherLogger = createLogger()
    const other = await download(tmpDir, { logger: otherLogger })
    void (other.result as any)[0]
    expect(warnings(otherLogger)).toHaveLength(1)
  })

  test("indexing returns updateFile and packageFile in the v26 order", async ({ tmpDir }) => {
    const webInstaller = await download(tmpDir, { webInstaller: true })
    const files: any = webInstaller.result
    expect(files[0]).toBe(path.join(webInstaller.pendingDir, "App-2.0.0.deb"))
    expect(files[1]).toBe(path.join(webInstaller.pendingDir, "package-2.0.0.7z"))
    expect([files[0], files[1]]).toEqual([webInstaller.result.updateFile, webInstaller.result.packageFile])

    const installer = await download(tmpDir)
    const installerFiles: any = installer.result
    expect(installerFiles[0]).toBe(path.join(installer.pendingDir, "App-2.0.0.deb"))
    expect(installerFiles[1]).toBeUndefined()
  })

  test("array destructuring and spreading return the files in the v26 order", async ({ tmpDir }) => {
    const webInstaller = await download(tmpDir, { webInstaller: true })
    const [updateFile, packageFile] = webInstaller.result as any
    expect([updateFile, packageFile]).toEqual([path.join(webInstaller.pendingDir, "App-2.0.0.deb"), path.join(webInstaller.pendingDir, "package-2.0.0.7z")])
    expect([...(webInstaller.result as any)]).toEqual([updateFile, packageFile])

    const installer = await download(tmpDir)
    expect([...(installer.result as any)]).toEqual([path.join(installer.pendingDir, "App-2.0.0.deb")])
  })

  test("the result serializes and compares as the object: the array view is not enumerable and has no length", async ({ tmpDir }) => {
    const { result, pendingDir } = await download(tmpDir, { webInstaller: true })
    const expected = { updateFile: path.join(pendingDir, "App-2.0.0.deb"), packageFile: path.join(pendingDir, "package-2.0.0.7z") }
    expect(Object.keys(result)).toEqual(["updateFile", "packageFile"])
    expect(JSON.parse(JSON.stringify(result))).toEqual(expected)
    expect(result).toEqual(expected)
    expect({ ...result }).toEqual(expected)
    // a numeric length would make the object array-like to code that handles it as an object (e.g. lodash forEach)
    expect("length" in result).toBe(false)
  })
})

describe("quitAndInstall positional-argument normalization", () => {
  const REPLACED = "quitAndInstall(isSilent, isForceRunAfter) was replaced by quitAndInstall({ isSilent, isForceRunAfter })"

  // AppUpdater.normalizeQuitAndInstallOptions, which BaseUpdater.quitAndInstall and MacUpdater.quitAndInstall call first
  const normalize = (updater: DebUpdater, options?: unknown, legacyIsForceRunAfter?: boolean) => (updater as any).normalizeQuitAndInstallOptions(options, legacyIsForceRunAfter)

  test("each positional call maps to the options object, and the first one warns once per updater instance", async ({ tmpDir }) => {
    const { updater, warnings } = await createDebUpdater(tmpDir)
    // Without the shim the boolean lands in the destructured parameter, every field reads back
    // undefined, and a caller asking for a SILENT install silently gets a non-silent one.
    expect(normalize(updater, true, false)).toEqual({ isSilent: true, isForceRunAfter: false })
    expect(normalize(updater, true)).toEqual({ isSilent: true, isForceRunAfter: false })
    expect(normalize(updater, false, true)).toEqual({ isSilent: false, isForceRunAfter: true })

    expect(warnings(REPLACED)).toHaveLength(1)
    expect(warnings(REPLACED)[0]).toContain("https://www.electron.build/docs/migration/v27-runtime-changes#quitandinstall-takes-an-options-object")

    const other = await createDebUpdater(tmpDir)
    normalize(other.updater, true)
    expect(other.warnings(REPLACED)).toHaveLength(1)
  })

  test("the options object passes through untouched and does not warn", async ({ tmpDir }) => {
    const { updater, warnings } = await createDebUpdater(tmpDir)
    expect(normalize(updater, { isSilent: true, waitUntilNextLaunch: true })).toEqual({ isSilent: true, waitUntilNextLaunch: true })
    expect(warnings(REPLACED)).toEqual([])
  })

  test("no arguments produces an empty options object and does not warn", async ({ tmpDir }) => {
    const { updater, warnings } = await createDebUpdater(tmpDir)
    expect(normalize(updater)).toEqual({})
    expect(warnings(REPLACED)).toEqual([])
  })
})

describe("the removed UpdateCheckResult.versionInfo", () => {
  const REMOVED = "UpdateCheckResult.versionInfo was removed in electron-updater 7 and reads as undefined"
  const latest: UpdateInfo = {
    version: "2.0.0",
    files: [{ url: "App-2.0.0.deb", sha512: "hash", size: 100 }],
    path: "App-2.0.0.deb",
    sha512: "hash",
    releaseDate: "2026-01-01T00:00:00.000Z",
  }

  async function createUpdater(tmpDir: TmpDir, currentVersion: string) {
    const userDataPath = await tmpDir.getTempDir({ prefix: "updater-legacy-api" })
    const app: AppAdapter = {
      name: "TestApp",
      version: currentVersion,
      isPackaged: true,
      appUpdateConfigPath: path.join(userDataPath, "app-update.yml"),
      userDataPath,
      baseCachePath: userDataPath,
      whenReady: () => Promise.resolve(),
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    }
    const logger = createLogger()
    const updater = new DebUpdater(null, app)
    updater.logger = logger
    updater.updateManifestPublicKey = null
    updater.autoDownload = false
    updater.crossOriginHeaders = () => []
    ;(updater as any).clientPromise = Promise.resolve({
      feedBaseUrl: new URL("https://feed.example.com/"),
      setRequestHeaders: () => {},
      getLatestVersion: () => Promise.resolve(latest),
    })
    const removedWarnings = () => logger.warn.mock.calls.map(it => String(it[0])).filter(it => it.includes(REMOVED))
    return { updater, removedWarnings }
  }

  test("reads undefined on an available update and warns once per updater; updateInfo carries the update", async ({ tmpDir }) => {
    const { updater, removedWarnings } = await createUpdater(tmpDir, "1.0.0")

    const result = await updater.checkForUpdates()
    expect(result?.isUpdateAvailable).toBe(true)
    expect(result?.updateInfo).toEqual(latest)
    expect((result as any).versionInfo).toBeUndefined()
    expect((result as any).versionInfo).toBeUndefined()
    const second = await updater.checkForUpdates()
    expect((second as any).versionInfo).toBeUndefined()

    expect(removedWarnings().length).toBe(1)
    expect(removedWarnings()[0]).toContain("https://www.electron.build/docs/migration/v27-runtime-changes#updatecheckresultversioninfo-is-removed")

    // another updater instance announces it again
    const other = await createUpdater(tmpDir, "1.0.0")
    expect(((await other.updater.checkForUpdates()) as any).versionInfo).toBeUndefined()
    expect(other.removedWarnings().length).toBe(1)
  })

  test("reads undefined when no update is available", async ({ tmpDir }) => {
    const { updater, removedWarnings } = await createUpdater(tmpDir, "2.0.0")

    const result = await updater.checkForUpdates()
    expect(result?.isUpdateAvailable).toBe(false)
    expect(result?.updateInfo).toEqual(latest)
    expect((result as any).versionInfo).toBeUndefined()
    expect(removedWarnings().length).toBe(1)
  })

  test("is not enumerable, so the result serializes without it", async ({ tmpDir }) => {
    const { updater, removedWarnings } = await createUpdater(tmpDir, "2.0.0")

    const result = await updater.checkForUpdates()
    expect(Object.keys(result ?? {})).toEqual(["isUpdateAvailable", "updateInfo"])
    expect(JSON.parse(JSON.stringify(result))).toEqual({ isUpdateAvailable: false, updateInfo: latest })
    expect(removedWarnings()).toEqual([])
  })
})
