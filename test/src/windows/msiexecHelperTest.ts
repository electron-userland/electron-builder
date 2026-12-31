import { execFileSync } from "child_process"
import { writeFileSync } from "fs"
import { readFile, writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, expect, vi } from "vitest"
import {
  addedFileRenames,
  decodeMsiLog,
  describeMsiexecResult,
  evaluateIntuneDetectionRules,
  filesLostAtRestart,
  IntuneDetectionRule,
  parseDetectionResults,
  parseMsiIdentity,
  parseMsiUninstallEntries,
  parsePendingFileRenames,
  parseScheduledTaskResult,
  parseWindowsSession,
  readMsiIdentity,
  readMsiLogTail,
  replacementAtRestart,
  runMsiexec,
  runMsiexecAsIs,
  uninstallMsiProducts,
  windowsCommandLine,
} from "../helpers/msiexec"
import { runWindowsInstaller } from "../updater/blackboxInstallWindows"

vi.mock("../updater/blackboxInstallWindows", () => ({ runWindowsInstaller: vi.fn() }))
// the PowerShell run that lists the Uninstall registry keys
vi.mock("child_process", async importOriginal => ({ ...(await importOriginal<typeof import("child_process")>()), execFileSync: vi.fn() }))

// The msiexec helpers of msiInstall.e2e.ts with msiexec and PowerShell mocked, so they run on every OS and leave the machine alone.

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

  test("the tail leaves out the property dump and starts with the earlier lines that name the failure", async ({ tmpDir }) => {
    const logFile = path.join(await tmpDir.createTempDir({ prefix: "msi-log" }), "install.log")
    const lines = [
      "Action start 10:00:00: InstallFiles.",
      "Error 1925. You do not have sufficient privileges to complete this installation for all users of the machine.",
      "Action ended 10:00:01: InstallFiles. Return value 3.",
      "Action start 10:00:01: Rollback.",
      "Action ended 10:00:02: INSTALL. Return value 3.",
      "Property(S): UpgradeCode = {0A1B2C3D-0000-1111-2222-333344445555}",
      "Property(C): ALLUSERS = 1",
      "MSI (s) (5C:10) [10:00:02:000]: MainEngineThread is returning 1603",
    ]
    await writeFile(logFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join("\r\n"), "utf16le")]))

    expect(await readMsiLogTail(logFile)).toBe([lines[0], lines[1], lines[2], lines[3], lines[4], lines[7]].join("\n"))
    expect(await readMsiLogTail(logFile, 2)).toBe([lines[1], lines[2], "[...]", lines[4], lines[7]].join("\n"))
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

describe("pending file renames", () => {
  const dll = "C:\\Program Files\\App\\a.dll"
  const rollback = "C:\\Config.Msi\\1a2b.rbf"

  test("renames and deletions, with the prefixes of the registry value", () => {
    expect(parsePendingFileRenames("[]\r\n")).toEqual([])
    expect(parsePendingFileRenames(JSON.stringify([`\\??\\${rollback}`, "", `*1\\??\\${rollback}`, `!\\??\\${dll}`, `\\??\\${dll}`, `*2!\\??\\${rollback}`]))).toEqual([
      { from: rollback, to: null },
      { from: rollback, to: dll },
      { from: dll, to: rollback },
    ])
  })

  test("a file is lost when the last operation on it takes it away", () => {
    const upperCase = dll.toUpperCase()
    expect(filesLostAtRestart([dll], [{ from: rollback, to: null }])).toEqual([])
    expect(filesLostAtRestart([dll], [{ from: upperCase, to: null }])).toEqual([dll])
    expect(filesLostAtRestart([dll], [{ from: dll, to: rollback }])).toEqual([dll])
    // deleted, then replaced
    expect(
      filesLostAtRestart(
        [dll],
        [
          { from: dll, to: null },
          { from: rollback, to: upperCase },
        ]
      )
    ).toEqual([])
  })

  test("replacementAtRestart follows the last operation on the file", () => {
    const deleted = { from: dll, to: null }
    const replaced = { from: rollback, to: dll.toUpperCase() }
    expect(replacementAtRestart(dll, [deleted, replaced])).toBe(rollback)
    expect(replacementAtRestart(dll, [replaced, deleted])).toBeNull()
    expect(replacementAtRestart(dll, [{ from: rollback, to: null }])).toBeNull()
  })

  test("only the operations added since an earlier query count, also a repeated one", () => {
    const leftover = { from: dll, to: null }
    const added = { from: rollback, to: null }
    expect(addedFileRenames([leftover], [leftover, added])).toEqual([added])
    expect(addedFileRenames([leftover], [leftover, added, leftover])).toEqual([added, leftover])
    // the leftover entry is gone: nothing that was added may be dropped with it
    expect(addedFileRenames([leftover], [added])).toEqual([added])
  })
})

describe("Windows session", () => {
  const session = { elevated: false, sessionId: 1, desktop: "C:\\Users\\tést\\OneDrive\\Desktop", commonDesktop: "C:\\Users\\Public\\Desktop" }

  test("elevation and the Desktop folders, with or without a byte order mark", () => {
    expect(parseWindowsSession(`${JSON.stringify(session)}\r\n`)).toEqual(session)
    expect(parseWindowsSession(`\uFEFF${JSON.stringify({ ...session, elevated: true })}`)).toEqual({ ...session, elevated: true })
  })

  test("an answer of another shape is an error, not a session that is not elevated", () => {
    expect(() => parseWindowsSession(JSON.stringify({ ...session, elevated: "True" }))).toThrow("Unexpected Windows session")
    expect(() => parseWindowsSession(JSON.stringify({ ...session, sessionId: null }))).toThrow("Unexpected Windows session")
    expect(() => parseWindowsSession(JSON.stringify({ ...session, desktop: "" }))).toThrow("Unexpected Windows session")
    expect(() => parseWindowsSession(JSON.stringify({ elevated: true, sessionId: 1, desktop: session.desktop }))).toThrow("Unexpected Windows session")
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

describe("windowsCommandLine", () => {
  test("quotes an argument with a space, a tab or a quote, and an empty one", () => {
    expect(windowsCommandLine(["/i", "C:\\tmp\\EB MSI 1.0.0.msi", "/qn", "/l*v", "C:\\tmp\\install.log"])).toBe('/i "C:\\tmp\\EB MSI 1.0.0.msi" /qn /l*v C:\\tmp\\install.log')
    expect(windowsCommandLine(["a\tb", ""])).toBe('"a\tb" ""')
  })

  test("escapes a quote, and the backslashes before a quote or before the closing quote", () => {
    expect(windowsCommandLine(['say "hi"'])).toBe('"say \\"hi\\""')
    expect(windowsCommandLine(['a\\"b'])).toBe('"a\\\\\\"b"')
    expect(windowsCommandLine(["C:\\my dir\\"])).toBe('"C:\\my dir\\\\"')
    // without a quote to escape, backslashes stay as they are
    expect(windowsCommandLine(["C:\\dir\\"])).toBe("C:\\dir\\")
  })
})

describe("scheduled task result", () => {
  test("the exit code of the program, with or without a byte order mark", () => {
    expect(parseScheduledTaskResult('{"lastTaskResult":0}\r\n')).toBe(0)
    expect(parseScheduledTaskResult('\uFEFF{"lastTaskResult":1603}')).toBe(1603)
    // ERROR_FILE_NOT_FOUND as an HRESULT: the Task Scheduler could not start the program
    expect(parseScheduledTaskResult('{"lastTaskResult":2147942402}')).toBe(2147942402)
  })

  test("an answer of another shape is an error, not an exit code", () => {
    expect(() => parseScheduledTaskResult('{"lastTaskResult":"0"}')).toThrow("Unexpected scheduled task result")
    expect(() => parseScheduledTaskResult("{}")).toThrow("Unexpected scheduled task result")
    expect(() => parseScheduledTaskResult("Register-ScheduledTask : Access is denied.")).toThrow(SyntaxError)
  })
})

describe("runMsiexec as SYSTEM", () => {
  const installer = vi.mocked(runWindowsInstaller)
  const powershell = vi.mocked(execFileSync)

  afterEach(() => {
    vi.useRealTimers()
    installer.mockReset()
    powershell.mockReset()
  })

  test("runs msiexec through a scheduled task with its arguments on one command line", async () => {
    powershell.mockReturnValue('{"lastTaskResult":0}')

    const result = await runMsiexec(["/i", "C:\\tmp\\EB MSI 1.0.0.msi"], "C:\\tmp\\install.log", 60 * 1000, "system")

    expect(result).toEqual({ args: ["/i", "C:\\tmp\\EB MSI 1.0.0.msi", "/qn", "/norestart", "/l*v", "C:\\tmp\\install.log"], code: 0, logFile: "C:\\tmp\\install.log" })
    expect(installer).not.toHaveBeenCalled()
    expect(powershell).toHaveBeenCalledTimes(1)
    const [file, args, options] = powershell.mock.calls[0]
    expect(file).toBe("powershell.exe")
    const script = Buffer.from(String(args?.[args.length - 1]), "base64").toString("utf16le")
    expect(script).toContain("New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM'")
    expect(script).toContain("Unregister-ScheduledTask")
    expect(options?.env?.EB_TASK_FILE).toBe("msiexec.exe")
    expect(options?.env?.EB_TASK_ARGUMENTS).toBe('/i "C:\\tmp\\EB MSI 1.0.0.msi" /qn /norestart /l*v C:\\tmp\\install.log')
    expect(options?.env?.EB_TASK_TIMEOUT_SECONDS).toBe("60")
    expect(options?.env?.EB_TASK_NAME).toMatch(/^electron-builder-test-\d+-\d+$/)
    // the task outlasts the deadline of the script, which stops it and reports the timeout itself
    expect(script).toContain("-ExecutionTimeLimit (New-TimeSpan -Seconds ($timeout + 60))")
    // and PowerShell outlasts the task
    expect(options?.timeout).toBe(180 * 1000)
  })

  test("runs again while another installation is in progress (1618)", async () => {
    vi.useFakeTimers()
    powershell.mockReturnValueOnce('{"lastTaskResult":1618}').mockReturnValueOnce('{"lastTaskResult":1603}')

    const pending = runMsiexec(["/x", "app.msi"], "uninstall.log", undefined, "system")
    await vi.advanceTimersByTimeAsync(10 * 1000)

    expect((await pending).code).toBe(1603)
    expect(powershell).toHaveBeenCalledTimes(2)
  })

  test("a task that cannot be registered or does not end is an error, not an exit code", async () => {
    powershell.mockImplementation(() => {
      throw new Error("Command failed: powershell.exe ... did not end within 300 s as SYSTEM")
    })

    await expect(runMsiexec(["/i", "app.msi"], "install.log", undefined, "system")).rejects.toThrow("did not end within 300 s as SYSTEM")
    expect(powershell).toHaveBeenCalledTimes(1)
  })
})

// Runs in `finally` blocks, where it must not replace the error of the test: whatever goes wrong, it resolves.
describe("uninstallMsiProducts", () => {
  const installer = vi.mocked(runWindowsInstaller)
  const powershell = vi.mocked(execFileSync)
  const first = { hive: "HKLM", productCode: "{0A1B2C3D-0000-1111-2222-333344445555}", displayName: "EB MSI", displayVersion: "1.0.0.0" }
  const second = { ...first, productCode: "{FFFFFFFF-0000-1111-2222-333344445555}", displayVersion: "1.0.1.0" }

  afterEach(() => {
    installer.mockReset()
    powershell.mockReset()
  })

  test("does nothing when the products cannot be listed or there are none", async ({ tmpDir }) => {
    const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })

    powershell.mockImplementationOnce(() => {
      throw new Error("spawnSync powershell.exe ENOENT")
    })
    await expect(uninstallMsiProducts("EB MSI", logDir)).resolves.toBeUndefined()

    powershell.mockReturnValueOnce("[]")
    await expect(uninstallMsiProducts("EB MSI", logDir)).resolves.toBeUndefined()

    expect(powershell).toHaveBeenCalledTimes(2)
    expect(powershell.mock.calls[1][0]).toBe("powershell.exe")
    expect(powershell.mock.calls[1][2]?.env?.EB_MSI_DISPLAY_NAME).toBe("EB MSI")
    expect(powershell.mock.calls[1][2]?.env?.EB_MSI_USER_UNINSTALL_KEY).toBe("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall")
    expect(installer).not.toHaveBeenCalled()
  })

  test("uninstalls every product by its ProductCode", async ({ tmpDir }) => {
    const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })
    powershell.mockReturnValue(JSON.stringify([first, second]))
    installer.mockResolvedValue(0)

    await expect(uninstallMsiProducts("EB MSI", logDir)).resolves.toBeUndefined()

    expect(installer.mock.calls.map(call => call[1].slice(0, 5))).toEqual([
      ["/x", first.productCode, "/qn", "/norestart", "/l*v"],
      ["/x", second.productCode, "/qn", "/norestart", "/l*v"],
    ])
    for (const call of installer.mock.calls) {
      expect(call[0]).toBe("msiexec.exe")
      expect(call[1]).toHaveLength(6)
      expect(path.dirname(call[1][5])).toBe(logDir)
    }
  })

  test("an msiexec that cannot run or that fails is not thrown, and the next product is still uninstalled", async ({ tmpDir }) => {
    const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })
    powershell.mockReturnValue(JSON.stringify([first, second]))

    installer.mockRejectedValueOnce(new Error("msiexec.exe /x did not exit within 300000 ms")).mockResolvedValueOnce(0)
    await expect(uninstallMsiProducts("EB MSI", logDir)).resolves.toBeUndefined()
    expect(installer).toHaveBeenCalledTimes(2)

    installer.mockResolvedValueOnce(1603).mockResolvedValueOnce(0)
    await expect(uninstallMsiProducts("EB MSI", logDir)).resolves.toBeUndefined()
    expect(installer).toHaveBeenCalledTimes(4)
    expect(installer.mock.calls[3][1].slice(0, 2)).toEqual(["/x", second.productCode])
  })

  test("uninstalls as SYSTEM, which alone can remove a per-user installation of SYSTEM", async ({ tmpDir }) => {
    const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })
    powershell.mockReturnValueOnce(JSON.stringify([{ ...first, hive: "HKCU" }])).mockReturnValueOnce('{"lastTaskResult":0}')

    await expect(uninstallMsiProducts("EB MSI", logDir, "system")).resolves.toBeUndefined()

    expect(installer).not.toHaveBeenCalled()
    expect(powershell).toHaveBeenCalledTimes(2)
    // the products are listed with the Uninstall key of SYSTEM, where a per-user product of SYSTEM is registered, not of the runner user
    expect(powershell.mock.calls[0][2]?.env?.EB_MSI_DISPLAY_NAME).toBe("EB MSI")
    expect(powershell.mock.calls[0][2]?.env?.EB_MSI_USER_UNINSTALL_KEY).toBe("Registry::HKEY_USERS\\S-1-5-18\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall")
    expect(powershell.mock.calls[1][2]?.env?.EB_TASK_ARGUMENTS).toMatch(/^\/x \{0A1B2C3D-0000-1111-2222-333344445555\} \/qn \/norestart \/l\*v /)
  })
})

// Intune runs a line-of-business MSI with one argument added: `msiexec /i <file> /q`. Anything runMsiexec adds would change the run.
describe("runMsiexecAsIs", () => {
  const installer = vi.mocked(runWindowsInstaller)
  const powershell = vi.mocked(execFileSync)

  afterEach(() => {
    vi.useRealTimers()
    installer.mockReset()
    powershell.mockReset()
  })

  test("runs msiexec with the arguments it is given and nothing else", async () => {
    installer.mockResolvedValue(0)

    const result = await runMsiexecAsIs(["/i", "C:\\tmp\\EB MSI 1.0.0.msi", "/q"])

    expect(result).toEqual({ args: ["/i", "C:\\tmp\\EB MSI 1.0.0.msi", "/q"], code: 0, logFile: null })
    expect(installer.mock.calls).toEqual([["msiexec.exe", ["/i", "C:\\tmp\\EB MSI 1.0.0.msi", "/q"], 5 * 60 * 1000]])
  })

  test("as SYSTEM, the command line of the scheduled task has the arguments alone", async () => {
    powershell.mockReturnValue('{"lastTaskResult":0}')

    const result = await runMsiexecAsIs(["/x", "{0A1B2C3D-0000-1111-2222-333344445555}", "/q"], undefined, "system")

    expect(result).toEqual({ args: ["/x", "{0A1B2C3D-0000-1111-2222-333344445555}", "/q"], code: 0, logFile: null })
    expect(installer).not.toHaveBeenCalled()
    expect(powershell.mock.calls[0][2]?.env?.EB_TASK_FILE).toBe("msiexec.exe")
    expect(powershell.mock.calls[0][2]?.env?.EB_TASK_ARGUMENTS).toBe("/x {0A1B2C3D-0000-1111-2222-333344445555} /q")
  })

  test("runs again while another installation is in progress (1618)", async () => {
    vi.useFakeTimers()
    installer.mockResolvedValueOnce(1618).mockResolvedValueOnce(1603)

    const pending = runMsiexecAsIs(["/i", "app.msi", "/q"])
    await vi.advanceTimersByTimeAsync(10 * 1000)

    expect((await pending).code).toBe(1603)
    expect(installer).toHaveBeenCalledTimes(2)
  })

  test("a run without a log is described by its exit code, without reading a log", async () => {
    const message = await describeMsiexecResult({ args: ["/i", "app.msi", "/q"], code: 1603, logFile: null })

    expect(message).toBe("msiexec /i app.msi /q exited with code 1603. (no log: the command line has no /l*v)")
  })
})

describe("MSI identity", () => {
  const properties = {
    ProductCode: "{0A1B2C3D-0000-1111-2222-333344445555}",
    UpgradeCode: "{FFFFFFFF-0000-1111-2222-333344445555}",
    ProductVersion: "1.0.1.0",
    ProductName: "EB MSI",
    ALLUSERS: "2",
    MSIINSTALLPERUSER: "1",
  }
  const identity = {
    productCode: properties.ProductCode,
    upgradeCode: properties.UpgradeCode,
    productVersion: "1.0.1.0",
    allUsers: "2",
    msiInstallPerUser: "1",
  }

  test("the codes, the version and the install scope, with or without a byte order mark", () => {
    expect(parseMsiIdentity(`${JSON.stringify(properties)}\r\n`)).toEqual(identity)
    expect(parseMsiIdentity(`\uFEFF${JSON.stringify(properties)}`)).toEqual(identity)
  })

  test("a package without ALLUSERS or MSIINSTALLPERUSER", () => {
    const { ALLUSERS, MSIINSTALLPERUSER, ...perMachineDefault } = properties
    expect([ALLUSERS, MSIINSTALLPERUSER]).toEqual(["2", "1"])
    expect(parseMsiIdentity(JSON.stringify(perMachineDefault))).toEqual({ ...identity, allUsers: null, msiInstallPerUser: null })
  })

  test("a table without a ProductCode or an UpgradeCode in braces is an error, not an identity", () => {
    expect(() => parseMsiIdentity(JSON.stringify({ ...properties, UpgradeCode: undefined }))).toThrow("Unexpected MSI Property table")
    expect(() => parseMsiIdentity(JSON.stringify({ ...properties, ProductCode: "0A1B2C3D-0000-1111-2222-333344445555" }))).toThrow("Unexpected MSI Property table")
    expect(() => parseMsiIdentity(JSON.stringify({ ...properties, ProductVersion: 1 }))).toThrow("Unexpected MSI Property table")
    expect(() => parseMsiIdentity(JSON.stringify([properties]))).toThrow("Unexpected MSI Property table")
    expect(() => parseMsiIdentity("Exception calling InvokeMember")).toThrow(SyntaxError)
  })

  test("reads the Property table of the file with PowerShell", () => {
    const powershell = vi.mocked(execFileSync)
    powershell.mockReturnValueOnce(JSON.stringify(properties))

    expect(readMsiIdentity("C:\\tmp\\EB MSI 1.0.1.msi")).toEqual(identity)
    expect(powershell.mock.calls[0][0]).toBe("powershell.exe")
    expect(powershell.mock.calls[0][2]?.env?.EB_MSI_FILE).toBe("C:\\tmp\\EB MSI 1.0.1.msi")
    const args = powershell.mock.calls[0][1]
    const script = Buffer.from(String(args?.[args.length - 1]), "base64").toString("utf16le")
    expect(script).toContain("'OpenDatabase' 'InvokeMethod' @($env:EB_MSI_FILE, 0)")
    powershell.mockReset()
  })
})

describe("Intune detection rules", () => {
  const powershell = vi.mocked(execFileSync)
  const rules: Array<IntuneDetectionRule> = [
    { type: "msiProductCode", productCode: "{0A1B2C3D-0000-1111-2222-333344445555}", productVersion: "1.0.0.0" },
    { type: "fileVersion", path: "C:\\Program Files\\EB MSI\\EB MSI.exe", version: "1.0.0.0" },
    {
      type: "registryValue",
      keyPath: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{0A1B2C3D-0000-1111-2222-333344445555}",
      valueName: "DisplayVersion",
      version: "1.0.0.0",
    },
  ]

  afterEach(() => {
    vi.unstubAllEnvs()
    powershell.mockReset()
  })

  test("one boolean per rule, with or without a byte order mark", () => {
    expect(parseDetectionResults("[true,false,true]\r\n", 3)).toEqual([true, false, true])
    expect(parseDetectionResults("\uFEFF[false]", 1)).toEqual([false])
    // ConvertTo-Json of a one-element array prints the element alone in some hosts
    expect(parseDetectionResults("true", 1)).toEqual([true])
  })

  test("a result that does not answer every rule with a boolean is an error, not a detection", () => {
    expect(() => parseDetectionResults("[true,false]", 3)).toThrow("Unexpected detection results for 3 rules")
    expect(() => parseDetectionResults('[true,"False",true]', 3)).toThrow("Unexpected detection results")
    expect(() => parseDetectionResults("[]", 1)).toThrow("Unexpected detection results")
  })

  test("evaluates the rules as SYSTEM with a script and a rules file in the work dir", async ({ tmpDir }) => {
    vi.stubEnv("SystemRoot", "C:\\Windows")
    const workDir = await tmpDir.createTempDir({ prefix: "intune-detect" })
    powershell.mockImplementation(() => {
      // what the script writes as SYSTEM: Set-Content -Encoding UTF8 starts the file with a byte order mark
      writeFileSync(path.join(workDir, "result.json"), "\uFEFF[true,false,true]\r\n")
      return '{"lastTaskResult":0}'
    })

    expect(await evaluateIntuneDetectionRules(rules, workDir)).toEqual([true, false, true])

    expect(powershell).toHaveBeenCalledTimes(1)
    const env = powershell.mock.calls[0][2]?.env
    expect(env?.EB_TASK_FILE).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    const files = ["detect.ps1", "rules.json", "result.json"].map(name => path.join(workDir, name))
    expect(env?.EB_TASK_ARGUMENTS).toBe(windowsCommandLine(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ...files]))
    expect(JSON.parse(await readFile(path.join(workDir, "rules.json"), "utf8"))).toEqual(rules)
    const script = await readFile(path.join(workDir, "detect.ps1"), "utf8")
    // Windows PowerShell 5.1 reads a script file without a byte order mark in the ANSI code page
    expect(script.startsWith("\uFEFFparam([string]$RulesFile, [string]$ResultFile)")).toBe(true)
    for (const type of ["msiProductCode", "fileVersion", "registryValue"]) {
      expect(script).toContain(`'${type}' {`)
    }
    expect(script).toContain("OpenBaseKey('LocalMachine', 'Registry64')")
    expect(script).toContain('default { throw "Unknown detection rule type: $($rule.type)" }')
    // @(ConvertFrom-Json ...) in Windows PowerShell 5.1 is one item that holds the whole array of rules
    expect(script).not.toContain("@(ConvertFrom-Json")
    expect(script).toContain("$rules = ConvertFrom-Json -InputObject")
    expect(script).toContain("foreach ($rule in @($rules)) {")
  })

  test("a script that fails as SYSTEM is an error, not a rule that does not detect", async ({ tmpDir }) => {
    const workDir = await tmpDir.createTempDir({ prefix: "intune-detect" })
    powershell.mockReturnValue('{"lastTaskResult":1}')

    await expect(evaluateIntuneDetectionRules(rules, workDir)).rejects.toThrow("The detection script exited with code 1 as SYSTEM")
  })

  test("a script that leaves no result is an error", async ({ tmpDir }) => {
    const workDir = await tmpDir.createTempDir({ prefix: "intune-detect" })
    powershell.mockReturnValue('{"lastTaskResult":0}')

    await expect(evaluateIntuneDetectionRules(rules, workDir)).rejects.toThrow("ENOENT")
  })
})
