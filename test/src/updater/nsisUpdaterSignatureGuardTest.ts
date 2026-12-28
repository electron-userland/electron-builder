import { GenericServerOptions } from "builder-util-runtime"
import { NsisUpdater, verificationFailureMessage, type VerifyUpdateCodeSignature, type VerifyUpdateFileAuthenticodeSignature, type VerifyUpdateFileResult } from "electron-updater"
import type { AppAdapter } from "electron-updater/src/AppAdapter"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createNsisUpdater, createTestAppAdapter, writeRawUpdateConfig, writeUpdateConfig } from "../helpers/updaterTestUtil.js"

// NsisUpdater.verifySignature guard: an update is verified against the publisherName of the update config, else NsisUpdater.publisherName.
// Without either, no custom verifyUpdateCodeSignature hook is called, and the update is rejected unless the config opts out explicitly with
// `verifyUpdateCodeSignature: false` (written by electron-builder for win.verifyUpdateCodeSignature: false). An unpackaged app (dev mode)
// without any update config file is not verified. A packaged app whose update config file is missing (e.g. updateConfigPath names a
// missing file) is verified against NsisUpdater.publisherName, else the update is rejected (ERR_UPDATER_NO_PUBLISHER_NAME) without calling
// a custom verifier.

const MISSING_DOCS = "https://www.electron.build/docs/migration/v27-build-changes#missing-publishername-fails-update-verification"
const DISABLED_FRAGMENT = "disabled by configuration"

function mockLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

const messages = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map(call => String(call[0]))

describe("NsisUpdater verifySignature publisherName guard", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test("rejects the update when app-update.yml has no publisherName, without calling the verifier", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({
      provider: "generic",
      url: "https://example.com/updates",
    })
    const logger = mockLogger()
    updater.logger = logger
    const verifyHook = vi.fn(async () => ({ response: "success" as const }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    const result = await updater.verifySignature("/path/to/installer.exe")

    expect(result.response).toBe("failure")
    const message = result.response === "failure" ? result.message : ""
    expect(message).toContain("The update is rejected: app-update.yml has no publisherName")
    expect(message).toContain("win.sign.publisherName")
    expect(message).toContain("win.verifyUpdateCodeSignature: false")
    expect(message.endsWith(MISSING_DOCS)).toBe(true)
    // a custom verifier gets no publisher names to match, so it is not asked
    expect(verifyHook).not.toHaveBeenCalled()
    expect(messages(logger.warn).filter(it => it.includes(DISABLED_FRAGMENT))).toHaveLength(0)
  })

  test.each([
    ["publisherName: null", { publisherName: null }],
    ["an empty publisherName list", { publisherName: [] }],
    ["a publisherName without a string entry", { publisherName: [42] }],
    ["verifyUpdateCodeSignature: true", { verifyUpdateCodeSignature: true }],
    ['verifyUpdateCodeSignature: "false"', { verifyUpdateCodeSignature: "false" }],
  ])("rejects the update for %s", async (_name, extra) => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig({ provider: "generic", url: "https://example.com/updates", ...extra } as GenericServerOptions)
    updater.logger = mockLogger()
    const verifyHook = vi.fn(async () => ({ response: "success" as const }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    const result = await updater.verifySignature("/path/to/installer.exe")

    expect(result).toEqual({ response: "failure", message: expect.stringContaining("app-update.yml has no publisherName") })
    expect(verifyHook).not.toHaveBeenCalled()
  })

  test("skips verification with one warning per updater when app-update.yml opts out with verifyUpdateCodeSignature: false", async () => {
    const config = { provider: "generic", url: "https://example.com/updates", verifyUpdateCodeSignature: false } as GenericServerOptions
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig(config)
    const logger = mockLogger()
    updater.logger = logger
    const verifyHook = vi.fn(async () => ({ response: "failure" as const, message: "must not be called" }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })

    expect(verifyHook).not.toHaveBeenCalled()
    const warnings = messages(logger.warn).filter(it => it.includes(DISABLED_FRAGMENT))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("verifyUpdateCodeSignature: false")

    // per instance: another updater announces it again
    const other = await createNsisUpdater()
    other.updateConfigPath = await writeRawUpdateConfig(config)
    const otherLogger = mockLogger()
    other.logger = otherLogger
    // @ts-expect-error accessing a private method
    await other.verifySignature("/path/to/installer.exe")
    expect(messages(otherLogger.warn).filter(it => it.includes(DISABLED_FRAGMENT))).toHaveLength(1)
  })

  test("a publisherName wins over the opt-out marker: the update is verified", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({
      provider: "generic",
      url: "https://example.com/updates",
      publisherName: ["CN=Acme Corp"],
      verifyUpdateCodeSignature: false,
    })
    const logger = mockLogger()
    updater.logger = logger
    const verifyHook = vi.fn(async () => ({ response: "failure" as const, message: "wrong signer" }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: "wrong signer" })
    expect(verifyHook).toHaveBeenCalledWith(["CN=Acme Corp"], "/path/to/installer.exe")
    expect(messages(logger.warn).filter(it => it.includes(DISABLED_FRAGMENT))).toHaveLength(0)
  })

  test("autoUpdater.publisherName wins over verifyUpdateCodeSignature: false in app-update.yml: the update is verified", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({ provider: "generic", url: "https://example.com/updates", verifyUpdateCodeSignature: false })
    const logger = mockLogger()
    updater.logger = logger
    updater.publisherName = ["CN=Runtime Corp"]
    const verifyHook = vi.fn(async () => ({ response: "failure" as const, message: "wrong signer" }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: "wrong signer" })
    expect(verifyHook).toHaveBeenCalledWith(["CN=Runtime Corp"], "/path/to/installer.exe")
    expect(messages(logger.warn).filter(it => it.includes(DISABLED_FRAGMENT))).toHaveLength(0)
  })

  // no update config file at all: an unpackaged app (dev mode) is not verified; a packaged one (e.g. updateConfigPath names a missing file) is
  describe("no update config file", () => {
    async function createUpdaterWithoutConfig(isPackaged: boolean) {
      const updater = await createNsisUpdater()
      // @ts-expect-error accessing the protected app adapter
      vi.spyOn(updater.app, "isPackaged", "get").mockReturnValue(isPackaged)
      updater.setFeedURL({ provider: "generic", url: "https://example.com/updates" })
      updater.updateConfigPath = isPackaged ? "/nonexistent/dir/app-update.yml" : "/nonexistent/dir/dev-app-update.yml"
      const logger = mockLogger()
      updater.logger = logger
      return { updater, logger }
    }

    test("an unpackaged app (dev mode) without dev-app-update.yml is not verified, without calling the verifier or logging", async () => {
      const { updater, logger } = await createUpdaterWithoutConfig(false)
      const verifyHook = vi.fn(async () => ({ response: "failure" as const, message: "must not be called" }))
      updater.verifyUpdateFileAuthenticodeSignature = verifyHook

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })

      expect(verifyHook).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
    })

    test("a packaged app without app-update.yml rejects the update with the default verifier, naming the ways forward", async () => {
      const { updater } = await createUpdaterWithoutConfig(true)

      // @ts-expect-error accessing a private method
      const error: unknown = await updater.verifySignature("/path/to/installer.exe").then(
        () => null,
        (e: unknown) => e
      )

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ code: "ERR_UPDATER_NO_PUBLISHER_NAME" })
      const message = error instanceof Error ? error.message : ""
      expect(message.startsWith("The update is rejected: the update config file of the packaged app (app-update.yml or the updateConfigPath file) is missing")).toBe(true)
      expect(message).toContain("autoUpdater.publisherName")
      expect(message.endsWith(MISSING_DOCS)).toBe(true)
    })

    // a custom verifier would get no names to match (one checking them with e.g. `every` would accept any signer), so it is not called,
    // whatever it would answer
    test.each([
      ["accepts every file", { response: "success" as const }],
      ["rejects the file", { response: "failure" as const, message: "not our signer" }],
    ])("a packaged app without app-update.yml rejects the update without calling a custom verifier that %s", async (_name, verifierResult) => {
      const { updater } = await createUpdaterWithoutConfig(true)
      const verifyHook = vi.fn(async () => verifierResult)
      updater.verifyUpdateFileAuthenticodeSignature = verifyHook

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).rejects.toMatchObject({ code: "ERR_UPDATER_NO_PUBLISHER_NAME" })
      expect(verifyHook).not.toHaveBeenCalled()
    })

    // the runtime value is normalized like the config's: no string entry means no publisherName
    test.each([
      ["an empty list", []],
      ["a list without a string entry", [123]],
    ])("a packaged app without app-update.yml rejects the update when autoUpdater.publisherName is %s", async (_name, publisherName: unknown) => {
      const { updater } = await createUpdaterWithoutConfig(true)
      updater.publisherName = publisherName as Array<string>
      const verifyHook = vi.fn(async () => ({ response: "success" as const }))
      updater.verifyUpdateFileAuthenticodeSignature = verifyHook

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).rejects.toMatchObject({ code: "ERR_UPDATER_NO_PUBLISHER_NAME" })
      expect(verifyHook).not.toHaveBeenCalled()
    })

    test("a packaged app without app-update.yml verifies against autoUpdater.publisherName with a custom verifier", async () => {
      const { updater } = await createUpdaterWithoutConfig(true)
      updater.publisherName = ["CN=Acme Corp"]
      const verifyHook = vi.fn(async () => ({ response: "success" as const }))
      updater.verifyUpdateFileAuthenticodeSignature = verifyHook

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
      expect(verifyHook).toHaveBeenCalledWith(["CN=Acme Corp"], "/path/to/installer.exe")
    })

    test("a packaged app without app-update.yml verifies against autoUpdater.publisherName with the default verifier", async () => {
      const { updater } = await createUpdaterWithoutConfig(true)
      updater.publisherName = ["CN=Acme Corp"]
      const verify = vi.spyOn(updater as any, "defaultVerifyAuthenticodeSignature").mockResolvedValue({ response: "success" })

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
      expect(verify).toHaveBeenCalledWith(["CN=Acme Corp"], "/path/to/installer.exe", null)
    })

    test("a packaged app without app-update.yml verifies against an autoUpdater.publisherName given as a single string", async () => {
      const { updater } = await createUpdaterWithoutConfig(true)
      updater.publisherName = "CN=Acme Corp"
      const verifyHook = vi.fn(async () => ({ response: "success" as const }))
      updater.verifyUpdateFileAuthenticodeSignature = verifyHook

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
      expect(verifyHook).toHaveBeenCalledWith(["CN=Acme Corp"], "/path/to/installer.exe")
    })
  })

  test("autoUpdater.publisherName is used when app-update.yml has none, and the publisherName of app-update.yml wins over it", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({ provider: "generic", url: "https://example.com/updates" })
    updater.logger = mockLogger()
    updater.publisherName = ["CN=Runtime Corp"]
    const verifyHook = vi.fn(async () => ({ response: "success" as const }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
    expect(verifyHook).toHaveBeenLastCalledWith(["CN=Runtime Corp"], "/path/to/installer.exe")

    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({
      provider: "generic",
      url: "https://example.com/updates",
      publisherName: ["CN=Build Corp"],
    })
    // @ts-expect-error accessing a private method
    await updater.verifySignature("/path/to/installer.exe")
    expect(verifyHook).toHaveBeenLastCalledWith(["CN=Build Corp"], "/path/to/installer.exe")
  })

  test.each([
    ["an empty list", []],
    ["a list without a string entry", [123]],
  ])("an app-update.yml without publisherName is rejected when autoUpdater.publisherName is %s", async (_name, publisherName: unknown) => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({ provider: "generic", url: "https://example.com/updates" })
    updater.logger = mockLogger()
    updater.publisherName = publisherName as Array<string>
    const verifyHook = vi.fn(async () => ({ response: "success" as const }))
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({
      response: "failure",
      message: expect.stringContaining("app-update.yml has no publisherName"),
    })
    expect(verifyHook).not.toHaveBeenCalled()
  })

  test("an unpackaged app (dev mode) with a dev-app-update.yml without publisherName is rejected too", async () => {
    const updater = await createNsisUpdater()
    // @ts-expect-error accessing the protected app adapter
    vi.spyOn(updater.app, "isPackaged", "get").mockReturnValue(false)
    updater.updateConfigPath = await writeRawUpdateConfig<GenericServerOptions>({ provider: "generic", url: "https://example.com/updates" })
    updater.logger = mockLogger()

    // @ts-expect-error accessing a private method
    await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: expect.stringContaining("dev-app-update.yml") })
  })

  test("does not warn and runs the verifier when publisherName is present", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
      provider: "generic",
      url: "https://example.com/updates",
      publisherName: ["Acme Corp"],
    })
    const logger = mockLogger()
    updater.logger = logger
    const verifyHook = vi.fn().mockResolvedValue({ response: "success" })
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    const result = await updater.verifySignature("/path/to/installer.exe")

    expect(result).toEqual({ response: "success" })
    expect(verifyHook).toHaveBeenCalledTimes(1)
    expect(verifyHook).toHaveBeenCalledWith(["Acme Corp"], "/path/to/installer.exe")
    expect(messages(logger.warn).filter(message => message.includes(DISABLED_FRAGMENT))).toHaveLength(0)
  })

  test("normalizes a single string publisherName to an array for the verifier", async () => {
    const updater = await createNsisUpdater()
    updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
      provider: "generic",
      url: "https://example.com/updates",
      publisherName: "Acme Corp" as any,
    })
    updater.logger = mockLogger()
    const verifyHook = vi.fn().mockResolvedValue({ response: "success" })
    updater.verifyUpdateFileAuthenticodeSignature = verifyHook

    // @ts-expect-error accessing a private method
    await updater.verifySignature("/path/to/installer.exe")

    expect(verifyHook).toHaveBeenCalledWith(["Acme Corp"], "/path/to/installer.exe")
  })

  // The default verifier matches a publisherName only when it is a distinguished name. An app-update.yml, a dev-app-update.yml or a
  // publisherName passed to the verifier can carry other entries, such as a bare name.
  describe("default verifier: publisherName that is not a distinguished name", () => {
    const DN_WARNING = "only when it is in distinguished name (DN) format"
    const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-must-be-a-distinguished-name"
    const dnWarnings = (logger: ReturnType<typeof mockLogger>) => logger.warn.mock.calls.map(call => String(call[0])).filter(message => message.includes(DN_WARNING))
    // The real verifier runs after the warning: on Windows Get-AuthenticodeSignature fails for the missing file, elsewhere there is no
    // PowerShell. The outcome is not what these tests are about.
    const settle = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        () => undefined
      )

    test("warns once per updater instance, naming the entries, the requirement and the migration guide, without the feed's secrets", { timeout: 120_000 }, async () => {
      const config = {
        provider: "generic",
        url: "https://example.com/updates?token=feed-secret",
        publisherName: ["My Company", "Other Company", "CN=My Company"],
      } as GenericServerOptions
      const updater = await createNsisUpdater()
      updater.updateConfigPath = await writeUpdateConfig(config)
      const logger = mockLogger()
      updater.logger = logger

      // @ts-expect-error accessing a private method
      await settle(updater.verifySignature("/path/to/installer.exe"))
      // @ts-expect-error accessing a private method
      await settle(updater.verifySignature("/path/to/installer.exe"))

      const warnings = dnWarnings(logger)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('publisherName "My Company", "Other Company" can never match the signer of an update')
      expect(warnings[0]).toContain('only when it is in distinguished name (DN) format, e.g. "CN=My Company, O=My Company, C=US"')
      expect(warnings[0]).toContain("dev-app-update.yml (or the updateConfigPath file)")
      expect(warnings[0].endsWith(DOCS)).toBe(true)
      expect(warnings[0]).not.toContain("feed-secret")

      // per instance: another updater announces it again
      const other = await createNsisUpdater()
      other.updateConfigPath = await writeUpdateConfig(config)
      const otherLogger = mockLogger()
      other.logger = otherLogger
      // @ts-expect-error accessing a private method
      await settle(other.verifySignature("/path/to/installer.exe"))
      expect(dnWarnings(otherLogger)).toHaveLength(1)
    })

    test("covers a publisherName passed to the default verifier directly (runtime configuration)", { timeout: 120_000 }, async () => {
      const updater = await createNsisUpdater()
      const logger = mockLogger()
      updater.logger = logger

      await settle(updater.verifyUpdateFileAuthenticodeSignature(["Acme Corp"], "/path/to/installer.exe"))
      await settle(updater.verifyUpdateFileAuthenticodeSignature(["Other Corp"], "/path/to/installer.exe"))

      const warnings = dnWarnings(logger)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('publisherName "Acme Corp" can never match')
    })

    test("does not warn for DNs (a CN-only one included), nor for a custom verifier", { timeout: 120_000 }, async () => {
      const updater = await createNsisUpdater()
      const logger = mockLogger()
      updater.logger = logger
      await settle(updater.verifyUpdateFileAuthenticodeSignature(["CN=Acme Corp, O=Acme Corp, C=US", "CN=Old Corp"], "/path/to/installer.exe"))
      expect(dnWarnings(logger)).toHaveLength(0)

      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "success" as const }))
      await updater.verifyUpdateFileAuthenticodeSignature(["Acme Corp"], "/path/to/installer.exe")
      expect(dnWarnings(logger)).toHaveLength(0)
    })
  })

  describe("legacy verifyUpdateCodeSignature", () => {
    test("setter and getter delegate to verifyUpdateFileAuthenticodeSignature with backwards-compatible interface", async () => {
      const updater = await createNsisUpdater()
      updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
        provider: "generic",
        url: "https://example.com/updates",
        publisherName: ["Acme Corp"],
      })
      updater.logger = mockLogger()

      // Using the legacy setter to set the new verifyUpdateFileAuthenticodeSignature hook
      const verifyHook = vi.fn().mockResolvedValue(null) // success as per old interface
      updater.verifyUpdateCodeSignature = verifyHook

      // Assert the CALL COUNT after each hop, not just toHaveBeenCalledWith: toHaveBeenCalledWith matches any
      // recorded call, so repeating it proves nothing after the first hop. The built-in verifier cannot verify this
      // missing file, so the success results asserted below come from the hook.
      // @ts-expect-error accessing a private method
      const innerMethodResult = await updater.verifySignature("/path/to/installer.exe")
      expect(innerMethodResult).toEqual({ response: "success" }) // private method uses new interface internally
      expect(verifyHook).toHaveBeenCalledTimes(1)
      expect(verifyHook).toHaveBeenNthCalledWith(1, ["Acme Corp"], "/path/to/installer.exe")

      const newGetterMethodResult = await updater.verifyUpdateFileAuthenticodeSignature(["Acme Corp"], "/path/to/installer.exe")
      expect(newGetterMethodResult).toEqual({ response: "success" }) // new method uses new interface internally
      expect(verifyHook).toHaveBeenCalledTimes(2)
      expect(verifyHook).toHaveBeenNthCalledWith(2, ["Acme Corp"], "/path/to/installer.exe")

      const legacyGetterMethodResult = await updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")
      expect(legacyGetterMethodResult).toBe(null) // legacy getter method still returns the old interface
      expect(verifyHook).toHaveBeenCalledTimes(3)
      expect(verifyHook).toHaveBeenNthCalledWith(3, ["Acme Corp"], "/path/to/installer.exe")
    })

    test("handles failure cases with backwards-compatible interface", async () => {
      const updater = await createNsisUpdater()
      updater.logger = mockLogger()
      const message = "custom verification failed"
      const verifyHook = vi.fn().mockResolvedValue(message) // error as per old interface
      updater.verifyUpdateCodeSignature = verifyHook

      const newGetterMethodResult = await updater.verifyUpdateFileAuthenticodeSignature(["Acme Corp"], "/path/to/installer.exe")
      expect(newGetterMethodResult).toEqual({ response: "failure", message })

      const legacyGetterMethodResult = await updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")
      expect(legacyGetterMethodResult).toBe(message)
    })

    test("fails closed instead of throwing when the underlying verifier returns a malformed result", async () => {
      const updater = await createNsisUpdater()
      updater.logger = mockLogger()
      // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => null)

      // the legacy contract is `string | null`, so a contract violation must surface as an error message, not a TypeError
      await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("unknown error")
    })

    test("reports a reason when the underlying verifier fails without a message", async () => {
      const updater = await createNsisUpdater()
      updater.logger = mockLogger()
      // @ts-expect-error intentionally violating the verifier contract to cover fail-closed behavior
      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "failure" }))

      // an empty message would be falsy, and legacy consumers read falsy as "verified"
      await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("unknown error")
    })

    test("getter is stable across reads and tracks the current verifier", async () => {
      const updater = await createNsisUpdater()
      updater.logger = mockLogger()

      expect(updater.verifyUpdateCodeSignature).toBe(updater.verifyUpdateCodeSignature)

      const before = updater.verifyUpdateCodeSignature
      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "failure" as const, message: "nope" }))
      expect(updater.verifyUpdateCodeSignature).not.toBe(before)
      await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("nope")
    })

    test("assigning null restores the default verifier", async () => {
      const updater = await createNsisUpdater()
      updater.logger = mockLogger()
      const custom = vi.fn(async () => ({ response: "success" as const }))
      updater.verifyUpdateFileAuthenticodeSignature = custom
      expect(updater.verifyUpdateFileAuthenticodeSignature).toBe(custom)

      updater.verifyUpdateFileAuthenticodeSignature = null
      expect(updater.verifyUpdateFileAuthenticodeSignature).not.toBe(custom)
    })

    test("the deprecated protected _verifyUpdateCodeSignature field still reaches the verifier", async () => {
      const updater = await createNsisUpdater()
      updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
        provider: "generic",
        url: "https://example.com/updates",
        publisherName: ["Acme Corp"],
      })
      updater.logger = mockLogger()
      const nativeVerifier = vi.fn(async () => ({ response: "failure" as const, message: "from the protected field" }))
      // @ts-expect-error assigning the deprecated protected member the way a subclass would
      updater._verifyUpdateCodeSignature = nativeVerifier

      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: "from the protected field" })
      expect(nativeVerifier).toHaveBeenCalledWith(["Acme Corp"], "/path/to/installer.exe")
    })

    // the electron-updater 6 contract: null or undefined when the file is verified, else the failure message (any string, the empty one included)
    describe.each(["verifyUpdateCodeSignature", "_verifyUpdateCodeSignature"])("a function assigned to %s keeps the electron-updater 6 contract", name => {
      test.each([
        ["null", null, { response: "success" }],
        ["undefined", undefined, { response: "success" }],
        ["a failure message", "why", { response: "failure", message: "why" }],
        ["an empty failure message", "", { response: "failure", message: "unknown error" }],
      ])("resolving %s", async (_label, resolved, expected) => {
        const updater = await createNsisUpdater()
        updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
          provider: "generic",
          url: "https://example.com/updates",
          publisherName: ["Acme Corp"],
        })
        const legacyVerifier = vi.fn(async () => resolved)
        // the protected member is assigned the way a subclass would
        Reflect.set(updater, name, legacyVerifier)

        // @ts-expect-error accessing a private method
        await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual(expected)
        expect(legacyVerifier).toHaveBeenCalledWith(["Acme Corp"], "/path/to/installer.exe")
      })
    })

    test.each(["verifyUpdateCodeSignature", "_verifyUpdateCodeSignature"])("assigning null to %s restores the default verify function", async name => {
      const updater = await createNsisUpdater()
      const defaultVerifier = updater.verifyUpdateFileAuthenticodeSignature
      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "success" as const }))

      Reflect.set(updater, name, null)
      expect(updater.verifyUpdateFileAuthenticodeSignature).toBe(defaultVerifier)
    })

    test("reading _verifyUpdateCodeSignature returns a function that resolves null for a verified file, else the failure message", async () => {
      const updater = await createNsisUpdater()
      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "success" as const }))
      // @ts-expect-error reading the deprecated protected member the way a subclass would
      const verified: VerifyUpdateCodeSignature = updater._verifyUpdateCodeSignature
      await expect(verified(["Acme Corp"], "/path/to/installer.exe")).resolves.toBeNull()

      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "failure" as const, message: "nope" }))
      // @ts-expect-error reading the deprecated protected member the way a subclass would
      const rejected: VerifyUpdateCodeSignature = updater._verifyUpdateCodeSignature
      await expect(rejected(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("nope")
    })

    test("a subclass that wraps the function it reads from _verifyUpdateCodeSignature runs its own check only for a verified file", async () => {
      const updater = await createNsisUpdater()
      updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
        provider: "generic",
        url: "https://example.com/updates",
        publisherName: ["Acme Corp"],
      })
      const extraCheck = vi.fn(async (_file: string) => "rejected by the extra check")
      // the electron-updater 6 pattern: call the function in place, and run the own check when it resolved null
      const wrap = () => {
        // @ts-expect-error reading the deprecated protected member the way a subclass would
        const original: VerifyUpdateCodeSignature = updater._verifyUpdateCodeSignature
        // @ts-expect-error assigning the deprecated protected member the way a subclass would
        updater._verifyUpdateCodeSignature = async (publisherNames: Array<string>, file: string) => (await original(publisherNames, file)) ?? extraCheck(file)
      }

      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "failure" as const, message: "wrong signer" }))
      wrap()
      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: "wrong signer" })
      expect(extraCheck).not.toHaveBeenCalled()

      updater.verifyUpdateFileAuthenticodeSignature = vi.fn(async () => ({ response: "success" as const }))
      wrap()
      // @ts-expect-error accessing a private method
      await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "failure", message: "rejected by the extra check" })
      expect(extraCheck).toHaveBeenCalledWith("/path/to/installer.exe")
    })

    describe("a subclass that reads _verifyUpdateCodeSignature as a { response } function and wraps it", () => {
      const READ_DOCS = "https://www.electron.build/docs/migration/v27-breaking-changes#prerelease-verify-update-code-signature-read"
      type Wrap = (inner: (publisherNames: Array<string>, file: string) => Promise<any>, publisherNames: Array<string>, file: string) => Promise<unknown>

      // what a subclass written against 7.0.0-alpha.9 to alpha.17 does: read the inherited verifier in its constructor and assign a wrapper
      class WrappingUpdater extends NsisUpdater {
        constructor(app: AppAdapter, base: VerifyUpdateFileAuthenticodeSignature, wrap: Wrap) {
          super(null, app)
          this.verifyUpdateFileAuthenticodeSignature = base
          const inner: (publisherNames: Array<string>, file: string) => Promise<any> = this._verifyUpdateCodeSignature
          this._verifyUpdateCodeSignature = async (publisherNames: Array<string>, file: string) => (await wrap(inner, publisherNames, file)) as VerifyUpdateFileResult
        }

        verify(file: string): Promise<VerifyUpdateFileResult> {
          // @ts-expect-error accessing a private method
          return this.verifySignature(file)
        }
      }

      async function createWrappingUpdater(base: VerifyUpdateFileAuthenticodeSignature, wrap: Wrap) {
        const updater = new WrappingUpdater(await createTestAppAdapter(), base, wrap)
        updater.logger = mockLogger()
        updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
          provider: "generic",
          url: "https://example.com/updates",
          publisherName: ["Acme Corp"],
        })
        return updater
      }

      const rejectedBySigner: VerifyUpdateFileAuthenticodeSignature = async () => ({ response: "failure", message: "wrong signer" })
      const verified: VerifyUpdateFileAuthenticodeSignature = async () => ({ response: "success" })

      test("a failure the read function resolved is not turned into a success result", async () => {
        const extraCheck = vi.fn(async () => ({ response: "success" as const }))
        const updater = await createWrappingUpdater(rejectedBySigner, async (inner, publisherNames, file) => {
          const result = await inner(publisherNames, file)
          return result.response === "failure" ? result : extraCheck()
        })

        const result = await updater.verify("/path/to/installer.exe")
        expect(result.response).toBe("failure")
        const message = verificationFailureMessage(result)
        expect(message?.startsWith("wrong signer. The update is rejected")).toBe(true)
        expect(message?.endsWith(READ_DOCS)).toBe(true)
        expect(extraCheck).toHaveBeenCalledTimes(1)
      })

      test.each([
        ["a failure result", { response: "failure", message: "rejected by the wrapper" }, { response: "failure", message: "rejected by the wrapper" }],
        ["the failure message it read", "wrong signer", { response: "failure", message: "wrong signer" }],
        ["null", null, { response: "success" }],
      ])("a wrapper that resolves %s after a failure is read as it resolved", async (_label, resolved, expected) => {
        const updater = await createWrappingUpdater(rejectedBySigner, async (inner, publisherNames, file) => {
          await inner(publisherNames, file)
          return resolved
        })
        await expect(updater.verify("/path/to/installer.exe")).resolves.toEqual(expected)
      })

      test("a verified file passes a wrapper that tolerates the null the read function resolves", async () => {
        const updater = await createWrappingUpdater(verified, async (inner, publisherNames, file) => {
          const result = await inner(publisherNames, file)
          return result?.response === "failure" ? result : { response: "success" }
        })
        await expect(updater.verify("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
      })

      test("a verified file is rejected by a wrapper that reads response from the null the read function resolves", async () => {
        const updater = await createWrappingUpdater(verified, async (inner, publisherNames, file) => {
          const result = await inner(publisherNames, file)
          return result.response === "failure" ? result : { response: "success" }
        })
        await expect(updater.verify("/path/to/installer.exe")).rejects.toThrow(TypeError)
      })

      test("the failure of another verification does not reject a later success", async () => {
        const updater = await createWrappingUpdater(rejectedBySigner, async (inner, publisherNames, file) => {
          const result = await inner(publisherNames, file)
          return result?.response === "failure" ? result : { response: "success" }
        })
        await expect(updater.verify("/path/to/installer.exe")).resolves.toEqual(expect.objectContaining({ response: "failure" }))

        updater.verifyUpdateFileAuthenticodeSignature = verified
        await expect(updater.verify("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
      })

      test("a subclass that wraps super.verifyUpdateCodeSignature keeps the electron-updater 6 contract", async () => {
        const extraCheck = vi.fn(async (_file: string): Promise<string | null> => null)
        class SuperWrappingUpdater extends NsisUpdater {
          get verifyUpdateCodeSignature(): VerifyUpdateCodeSignature {
            const inner = super.verifyUpdateCodeSignature
            return async (publisherNames: Array<string>, file: string) => (await inner(publisherNames, file)) ?? extraCheck(file)
          }

          set verifyUpdateCodeSignature(value: VerifyUpdateCodeSignature | null | undefined) {
            super.verifyUpdateCodeSignature = value
          }
        }
        const updater = new SuperWrappingUpdater(null, await createTestAppAdapter())
        updater.logger = mockLogger()

        updater.verifyUpdateFileAuthenticodeSignature = rejectedBySigner
        await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("wrong signer")
        expect(extraCheck).not.toHaveBeenCalled()

        updater.verifyUpdateFileAuthenticodeSignature = verified
        await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBeNull()
        extraCheck.mockResolvedValueOnce("rejected by the extra check")
        await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBe("rejected by the extra check")
        expect(extraCheck).toHaveBeenCalledTimes(2)
      })
    })

    describe.each(["verifyUpdateCodeSignature", "_verifyUpdateCodeSignature"])("what a function assigned to %s resolves", name => {
      const NEITHER = "the verify function resolved neither null, a failure message nor a result object"

      test.each([
        ["a success result", { response: "success" }, { response: "success" }],
        ["a failure result", { response: "failure", message: "why" }, { response: "failure", message: "why" }],
        ["a failure result without a message", { response: "failure" }, { response: "failure", message: "unknown error" }],
        ["a failure result with an empty message", { response: "failure", message: "" }, { response: "failure", message: "unknown error" }],
        ["a result with another response", { response: "verified" }, { response: "failure", message: "unknown error" }],
        ["an object without a response", { verified: true }, { response: "failure", message: NEITHER }],
        ["false", false, { response: "failure", message: NEITHER }],
        ["a number", 0, { response: "failure", message: NEITHER }],
      ])("is read for %s", async (_label, resolved, expected) => {
        const updater = await createNsisUpdater()
        updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
          provider: "generic",
          url: "https://example.com/updates",
          publisherName: ["Acme Corp"],
        })
        const verifier = vi.fn(async () => resolved)
        Reflect.set(updater, name, verifier)

        // @ts-expect-error accessing a private method
        await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual(expected)
        expect(verifier).toHaveBeenCalledWith(["Acme Corp"], "/path/to/installer.exe")
      })
    })

    describe("announcements of the deprecated _verifyUpdateCodeSignature", () => {
      const REDECLARED = "NsisUpdater._verifyUpdateCodeSignature is declared as a class field"
      const READ = "NsisUpdater._verifyUpdateCodeSignature is deprecated: reading it returns a function that resolves null"
      const DOCS = "https://www.electron.build/docs/migration/v27-runtime-changes#verifyupdatecodesignature-renamed-to-verifyupdatefileauthenticodesignature"
      const READ_DOCS = "https://www.electron.build/docs/migration/v27-breaking-changes#prerelease-verify-update-code-signature-read"

      async function createVerifiedUpdater() {
        const updater = await createNsisUpdater()
        updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
          provider: "generic",
          url: "https://example.com/updates",
          publisherName: ["Acme Corp"],
        })
        const logger = mockLogger()
        updater.logger = logger
        const verifier = vi.fn(async () => ({ response: "success" as const }))
        updater.verifyUpdateFileAuthenticodeSignature = verifier
        return { updater, logger, verifier }
      }

      test("a class field is not called, and the verification warns once per updater instance", async () => {
        const redeclare = (updater: Awaited<ReturnType<typeof createNsisUpdater>>, field: () => Promise<unknown>) =>
          // what a subclass's `_verifyUpdateCodeSignature = ...` class field does: an own data property that shadows the accessor
          Object.defineProperty(updater, "_verifyUpdateCodeSignature", { value: field, writable: true, enumerable: true, configurable: true })

        const { updater, logger, verifier } = await createVerifiedUpdater()
        const field = vi.fn(async () => "rejected by the field")
        redeclare(updater, field)

        // @ts-expect-error accessing a private method
        await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
        // @ts-expect-error accessing a private method
        await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
        expect(field).not.toHaveBeenCalled()
        expect(verifier).toHaveBeenCalledTimes(2)
        const warnings = messages(logger.warn).filter(it => it.includes(REDECLARED))
        expect(warnings).toHaveLength(1)
        expect(warnings[0].endsWith(DOCS)).toBe(true)

        const other = await createVerifiedUpdater()
        redeclare(other.updater, field)
        // @ts-expect-error accessing a private method
        await other.updater.verifySignature("/path/to/installer.exe")
        expect(messages(other.logger.warn).filter(it => it.includes(REDECLARED))).toHaveLength(1)
      })

      test("a function assigned through the accessor is called, and neither warning is logged", async () => {
        const { updater, logger, verifier } = await createVerifiedUpdater()
        const legacyVerifier = vi.fn(async () => null)
        Reflect.set(updater, "_verifyUpdateCodeSignature", legacyVerifier)

        // @ts-expect-error accessing a private method
        await expect(updater.verifySignature("/path/to/installer.exe")).resolves.toEqual({ response: "success" })
        expect(legacyVerifier).toHaveBeenCalledTimes(1)
        expect(verifier).not.toHaveBeenCalled()
        expect(messages(logger.warn).filter(it => it.includes(REDECLARED) || it.includes(READ))).toEqual([])
      })

      test("reading it warns once per updater instance", async () => {
        const { updater, logger } = await createVerifiedUpdater()
        Reflect.get(updater, "_verifyUpdateCodeSignature")
        Reflect.get(updater, "_verifyUpdateCodeSignature")
        const warnings = messages(logger.warn).filter(it => it.includes(READ))
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain("Read this._verifyUpdateFileAuthenticodeSignature for the result object")
        expect(warnings[0].endsWith(READ_DOCS)).toBe(true)

        const other = await createVerifiedUpdater()
        Reflect.get(other.updater, "_verifyUpdateCodeSignature")
        expect(messages(other.logger.warn).filter(it => it.includes(READ))).toHaveLength(1)
      })
    })

    test("preserves updater this-binding in both directions", async () => {
      const updater = await createNsisUpdater()
      updater.updateConfigPath = await writeUpdateConfig<GenericServerOptions>({
        provider: "generic",
        url: "https://example.com/updates",
        publisherName: ["Acme Corp"],
      })

      // The real assertion — expect(this).toBe(updater) — lives inside each hook, so each one needs a call-count
      // check to prove it ran at all.
      const newStyleHook = vi.fn(async function (this: typeof updater) {
        expect(this).toBe(updater)
        return { response: "success" as const }
      })
      updater.verifyUpdateFileAuthenticodeSignature = newStyleHook
      await expect(updater.verifyUpdateCodeSignature(["Acme Corp"], "/path/to/installer.exe")).resolves.toBeNull()
      expect(newStyleHook).toHaveBeenCalledTimes(1)

      const legacyHook = vi.fn(async function (this: typeof updater) {
        expect(this).toBe(updater)
        return null
      })
      updater.verifyUpdateCodeSignature = legacyHook

      // @ts-expect-error accessing a private method
      const innerMethodResult = await updater.verifySignature("/path/to/installer.exe")
      expect(innerMethodResult).toEqual({ response: "success" })
      expect(legacyHook).toHaveBeenCalledTimes(1)
    })
  })
})
