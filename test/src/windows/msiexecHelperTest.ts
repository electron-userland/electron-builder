import { writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, expect, vi } from "vitest"
import { decodeMsiLog, describeMsiexecResult, parseMsiUninstallEntries, readMsiLogTail, runMsiexec, uninstallMsiProducts } from "../helpers/msiexec"
import { runWindowsInstaller } from "../updater/blackboxInstallWindows"

vi.mock("../updater/blackboxInstallWindows", () => ({ runWindowsInstaller: vi.fn() }))

// The parts of the msiexec helpers of msiInstall.e2e.ts that need neither msiexec nor the registry, so they run on every OS.

const LOG_TEXT = [
  "=== Verbose logging started ===",
  "",
  "MSI (s) (5C:10) [10:00:00:000]: Product: Tést -- Installation failed.",
  "MSI (s) (5C:10) [10:00:00:001]: MainEngineThread is returning 1603",
  "",
].join("\r\n")

describe("msiexec log", () => {
  test("a UTF-16LE log with a BOM, as msiexec /l*v writes it", () => {
    expect(decodeMsiLog(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LOG_TEXT, "utf16le")]))).toBe(LOG_TEXT)
  })

  test("a UTF-8 log, with and without a BOM", () => {
    expect(decodeMsiLog(Buffer.from(LOG_TEXT, "utf8"))).toBe(LOG_TEXT)
    expect(decodeMsiLog(Buffer.from(`﻿${LOG_TEXT}`, "utf8"))).toBe(LOG_TEXT)
    expect(decodeMsiLog(Buffer.alloc(0))).toBe("")
  })

  test("the tail is the last non-empty lines", async ({ tmpDir }) => {
    const logFile = path.join(await tmpDir.createTempDir({ prefix: "msi-log" }), "install.log")
    await writeFile(logFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LOG_TEXT, "utf16le")]))

    expect(await readMsiLogTail(logFile, 2)).toBe(
      "MSI (s) (5C:10) [10:00:00:000]: Product: Tést -- Installation failed.\nMSI (s) (5C:10) [10:00:00:001]: MainEngineThread is returning 1603"
    )
    expect((await readMsiLogTail(logFile)).split("\n")).toHaveLength(3)
  })

  test("a missing log is reported instead of thrown, and the exit code stays in the message", async ({ tmpDir }) => {
    const logFile = path.join(await tmpDir.createTempDir({ prefix: "msi-log" }), "missing.log")

    expect(await readMsiLogTail(logFile)).toBe(`(no msiexec log at ${logFile}: ENOENT)`)
    const message = await describeMsiexecResult({ args: ["/i", "app.msi", "/qn"], code: 1603, logFile })
    expect(message).toContain("msiexec /i app.msi /qn exited with code 1603")
    expect(message).toContain("ENOENT")
  })
})

describe("Uninstall registry entries", () => {
  const entry = { hive: "HKLM", productCode: "{0A1B2C3D-0000-1111-2222-333344445555}", displayName: "EB MSI", displayVersion: "1.0.1.0" }

  test("an array, a single object and no output", () => {
    const second = { ...entry, hive: "HKCU", productCode: "{FFFFFFFF-0000-1111-2222-333344445555}" }
    expect(parseMsiUninstallEntries(JSON.stringify([entry, second]))).toEqual([entry, second])
    expect(parseMsiUninstallEntries(`${JSON.stringify(entry)}\r\n`)).toEqual([entry])
    expect(parseMsiUninstallEntries("[]")).toEqual([])
    expect(parseMsiUninstallEntries("\r\n")).toEqual([])
    expect(parseMsiUninstallEntries("null")).toEqual([])
  })

  test("a key without DisplayVersion", () => {
    expect(parseMsiUninstallEntries(JSON.stringify([{ ...entry, displayVersion: null }]))).toEqual([{ ...entry, displayVersion: null }])
  })

  test("an entry of another shape is an error, not an empty list", () => {
    expect(() => parseMsiUninstallEntries(JSON.stringify([{ ...entry, hive: "HKU" }]))).toThrow("Unexpected Uninstall registry entry")
    expect(() => parseMsiUninstallEntries(JSON.stringify([{ hive: "HKLM" }]))).toThrow("Unexpected Uninstall registry entry")
    expect(() => parseMsiUninstallEntries("Get-ChildItem : Access denied")).toThrow(SyntaxError)
  })
})

describe("runMsiexec", () => {
  const installer = vi.mocked(runWindowsInstaller)

  afterEach(() => {
    vi.useRealTimers()
    installer.mockReset()
  })

  test("runs silently, without a restart and with a verbose log", async () => {
    installer.mockResolvedValue(1603)

    const result = await runMsiexec(["/i", "app.msi", "APPLICATIONFOLDER=C:\\app"], "install.log")

    expect(result).toEqual({ args: ["/i", "app.msi", "APPLICATIONFOLDER=C:\\app", "/qn", "/norestart", "/l*v", "install.log"], code: 1603, logFile: "install.log" })
    expect(installer.mock.calls).toEqual([["msiexec.exe", result.args, 5 * 60 * 1000]])
  })

  test("runs again while another installation is in progress (1618)", async () => {
    vi.useFakeTimers()
    installer.mockResolvedValueOnce(1618).mockResolvedValueOnce(1618).mockResolvedValueOnce(0)

    const pending = runMsiexec(["/x", "app.msi"], "uninstall.log")
    await vi.advanceTimersByTimeAsync(20 * 1000)

    expect((await pending).code).toBe(0)
    expect(installer).toHaveBeenCalledTimes(3)
  })

  test("reports 1618 when the other installation does not end", async () => {
    vi.useFakeTimers()
    installer.mockResolvedValue(1618)

    const pending = runMsiexec(["/i", "app.msi"], "install.log")
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect((await pending).code).toBe(1618)
    expect(installer).toHaveBeenCalledTimes(12)
  })
})

// Runs in `finally` blocks: without PowerShell (off Windows) or without such a product it has nothing to do, and says so at most.
test("uninstallMsiProducts does not throw when the products cannot be listed or there are none", async ({ tmpDir }) => {
  const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })

  await expect(uninstallMsiProducts("EB MSI helper test: no such product", logDir)).resolves.toBeUndefined()
  expect(runWindowsInstaller).not.toHaveBeenCalled()
})
