import type { UpdateInfo } from "builder-util-runtime"
import { DebUpdater, NoOpLogger, type Logger } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { isDebugLogged, nonThrowingAppLogger, nonThrowingLogger } from "electron-updater/src/util"
import { describe, test, vi } from "vitest"

// isPackaged: false and no forceDevUpdateConfig, so checkForUpdates() logs why it skips and resolves to null (crossOriginHeaders set: it is
// required unpackaged too)
const stubApp: AppAdapter = {
  name: "TestApp",
  version: "1.0.0",
  isPackaged: false,
  appUpdateConfigPath: "/tmp/does-not-exist-app-update.yml",
  userDataPath: "/tmp",
  baseCachePath: "/tmp",
  whenReady: () => Promise.resolve(),
  relaunch: () => {},
  quit: () => {},
  onQuit: () => {},
}

const SKIP_MESSAGE = "Skip checkForUpdates because application is not packed"
const VERIFICATION_DISABLED = "update manifest signature verification is disabled"
const NO_DOWNLOAD_DEBUG = "checkForUpdatesAndNotify called, downloadPromise is null"

const newUpdater = (logger: Logger | null) => {
  const updater = new DebUpdater(null, stubApp)
  updater.logger = logger
  updater.crossOriginHeaders = () => []
  return updater
}

describe("AppUpdater logger", () => {
  test("the getter hands back the app's own logger, so logger-specific settings (electron-log transports) keep working", ({ expect }) => {
    const electronLogLike = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), transports: { file: { level: "warn" } } }
    const updater = newUpdater(electronLogLike)

    // the documented `autoUpdater.logger.transports.file.level = "info"` pattern
    ;(updater.logger as typeof electronLogLike).transports.file.level = "info"

    expect(updater.logger).toBe(electronLogLike)
    expect(electronLogLike.transports.file.level).toBe("info")
  })

  test("the default logger is console", ({ expect }) => {
    expect(new DebUpdater(null, stubApp).logger).toBe(console)
  })

  test("a throwing logger does not interrupt the update logic", async ({ expect }) => {
    const fail = () => {
      throw new Error("logger failure")
    }
    const throwing = { info: vi.fn(fail), warn: vi.fn(fail), error: vi.fn(fail), debug: vi.fn(fail) }
    const updater = newUpdater(throwing)

    await expect(updater.checkForUpdates()).resolves.toBeNull()
    await expect(updater.checkForUpdatesAndNotify()).resolves.toBeNull()

    expect(throwing.info).toHaveBeenCalledWith(expect.stringContaining(SKIP_MESSAGE))
    expect(throwing.debug).toHaveBeenCalledWith(NO_DOWNLOAD_DEBUG)
  })

  test("a throwing logger does not reject a check that reaches a limited log site", async ({ expect, tmpDir }) => {
    const userDataPath = await tmpDir.getTempDir({ prefix: "updater-logger" })
    const fail = () => {
      throw new Error("logger failure")
    }
    const throwing = { info: vi.fn(fail), warn: vi.fn(fail), error: vi.fn(fail), debug: vi.fn(fail) }
    // packaged, so the check runs; no manifest key, so verifyManifestSignature warns through limitedLogger
    const updater = new DebUpdater(null, { ...stubApp, isPackaged: true, userDataPath })
    updater.logger = throwing
    updater.crossOriginHeaders = () => []
    updater.updateManifestPublicKey = null
    updater.autoDownload = false
    const latest: UpdateInfo = {
      version: "2.0.0",
      files: [{ url: "App-2.0.0.deb", sha512: "hash", size: 100 }],
      path: "App-2.0.0.deb",
      sha512: "hash",
      releaseDate: "2026-01-01T00:00:00.000Z",
    }
    ;(updater as any).clientPromise = Promise.resolve({
      feedBaseUrl: new URL("https://feed.example.com/"),
      setRequestHeaders: () => {},
      getLatestVersion: () => Promise.resolve(latest),
    })

    await expect(updater.checkForUpdates()).resolves.toMatchObject({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } })
    expect(throwing.warn).toHaveBeenCalledWith(expect.stringContaining(VERIFICATION_DISABLED))
  })

  test("debug messages reach a logger that has debug(), and are dropped for one without it", async ({ expect }) => {
    const withDebug = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    await expect(newUpdater(withDebug).checkForUpdatesAndNotify()).resolves.toBeNull()
    expect(withDebug.debug).toHaveBeenCalledWith(NO_DOWNLOAD_DEBUG)

    const withoutDebug = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    await expect(newUpdater(withoutDebug).checkForUpdatesAndNotify()).resolves.toBeNull()
    expect(withoutDebug.info).toHaveBeenCalledWith(expect.stringContaining(SKIP_MESSAGE))
  })

  test("setting the logger to null disables logging", async ({ expect }) => {
    const updater = newUpdater(null)

    expect(updater.logger).toBeInstanceOf(NoOpLogger)
    await expect(updater.checkForUpdatesAndNotify()).resolves.toBeNull()
  })

  test("the log reaches the error() an app gives a NoOpLogger", ({ expect }) => {
    const error = vi.fn()
    const updater = newUpdater(Object.assign(new NoOpLogger(), { error }))

    updater.log.error("x")

    expect(error).toHaveBeenCalledWith("x")
  })

  test("after the logger is set to null, the log reaches an error() assigned to the logger the getter hands back", ({ expect }) => {
    const updater = newUpdater(null)
    const error = vi.fn()
    updater.logger!.error = error

    updater.log.error("x")

    expect(error).toHaveBeenCalledWith("x")
  })
})

describe("isDebugLogged", () => {
  const withoutDebug = { info() {}, warn() {}, error() {} }
  const withDebug = { ...withoutDebug, debug() {} }

  test("follows the loggers made by nonThrowingLogger to the logger they wrap", ({ expect }) => {
    expect(isDebugLogged(withoutDebug)).toBe(false)
    expect(isDebugLogged(withDebug)).toBe(true)
    expect(isDebugLogged(nonThrowingLogger(nonThrowingLogger(withoutDebug)))).toBe(false)
    expect(isDebugLogged(nonThrowingLogger(nonThrowingLogger(withDebug)))).toBe(true)
  })

  test("an updater's log is debug-logged only when the app's logger has debug()", ({ expect }) => {
    expect(isDebugLogged(newUpdater(withoutDebug).log)).toBe(false)
    expect(isDebugLogged(newUpdater(withDebug).log)).toBe(true)
  })

  test("an updater whose logger is set to null is not debug-logged", ({ expect }) => {
    expect(isDebugLogged(newUpdater(null).log)).toBe(false)
  })

  test("an updater whose logger is set to a NoOpLogger is not debug-logged", ({ expect }) => {
    expect(isDebugLogged(newUpdater(new NoOpLogger()).log)).toBe(false)
  })

  test("an updater whose logger subclasses NoOpLogger without its own debug() is not debug-logged, and the log reaches the subclass's own methods", ({ expect }) => {
    expect(isDebugLogged(newUpdater(new (class extends NoOpLogger {})()).log)).toBe(false)

    const report = vi.fn()
    class ReportingLogger extends NoOpLogger {
      error(message?: any) {
        report(message)
      }
    }
    const updater = newUpdater(new ReportingLogger())
    updater.log.error("x")

    expect(isDebugLogged(updater.log)).toBe(false)
    expect(report).toHaveBeenCalledWith("x")
  })

  test("an updater whose logger is a NoOpLogger given its own debug(), or a subclass that overrides debug(), is debug-logged", ({ expect }) => {
    class DebugLogger extends NoOpLogger {
      debug() {}
    }

    expect(isDebugLogged(newUpdater(Object.assign(new NoOpLogger(), { debug() {} })).log)).toBe(true)
    expect(isDebugLogged(newUpdater(new DebugLogger()).log)).toBe(true)
  })
})

describe("nonThrowingAppLogger", () => {
  test("leaves out debug() for a logger whose debug() is the no-op of NoOpLogger, so a log limiter sees that it drops debug messages", ({ expect }) => {
    expect(nonThrowingAppLogger(new NoOpLogger()).debug).toBeUndefined()
    expect(nonThrowingAppLogger(new (class extends NoOpLogger {})()).debug).toBeUndefined()
    expect(nonThrowingAppLogger(Object.assign(new NoOpLogger(), { debug() {} })).debug).toBeTypeOf("function")
  })
})
