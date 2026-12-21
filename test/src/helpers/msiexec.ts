import { execFileSync } from "child_process"
import { readFile } from "fs/promises"
import * as path from "path"
import { runWindowsInstaller } from "../updater/blackboxInstallWindows"

/** ERROR_INSTALL_ALREADY_RUNNING: Windows Installer runs one installation at a time on a machine. */
const MSIEXEC_ALREADY_RUNNING = 1618

export interface MsiexecResult {
  readonly args: ReadonlyArray<string>
  readonly code: number | null
  readonly logFile: string
}

/** An MSI product in an Uninstall registry key ("Apps & features"), as {@link queryMsiUninstallEntries} finds it. */
export interface MsiUninstallEntry {
  /**
   * HKLM: the 64-bit view, where Windows Installer registers an x64 product, per-machine or per-user. HKLM32: WOW6432Node.
   * HKCU: the key of the user, which Windows Installer does not write for either scope.
   */
  readonly hive: "HKLM" | "HKLM32" | "HKCU"
  /** The name of the key, which Windows Installer names after the ProductCode: `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`. */
  readonly productCode: string
  readonly displayName: string
  readonly displayVersion: string | null
}

/** The text of a log `msiexec /l*v` wrote: UTF-16LE with a BOM. A log without that BOM is read as UTF-8. */
export function decodeMsiLog(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString("utf16le")
  }
  return data.toString("utf8").replace(/^﻿/, "")
}

/** A line of the property dump (the `p` of `/l*v`) that ends a verbose log: one per property, well over a hundred. */
const PROPERTY_DUMP_LINE = /^Property\([A-Z]\): /
/** A line that names what failed: the action that ended with a failure, or a Windows Installer error number. */
const FAILURE_LINE = /Return value 3|Error \d+/

/**
 * The last `lineCount` non-empty lines of an msiexec log without its property dump, for an assertion message. The lines before
 * them that name a failure (at most 20) come first, because a rollback can push them out of the tail. Never throws: a missing
 * log is reported as text.
 */
export async function readMsiLogTail(logFile: string, lineCount = 60): Promise<string> {
  let data: Buffer
  try {
    data = await readFile(logFile)
  } catch (error: any) {
    return `(no msiexec log at ${logFile}: ${error.code ?? error.message})`
  }
  const lines = decodeMsiLog(data)
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0 && !PROPERTY_DUMP_LINE.test(line))
  const tail = lines.slice(-lineCount).join("\n")
  const failures = lines
    .slice(0, -lineCount)
    .filter(line => FAILURE_LINE.test(line))
    .slice(0, 20)
  return failures.length === 0 ? tail : `${failures.join("\n")}\n[...]\n${tail}`
}

/**
 * Runs `msiexec <args> /qn /norestart /l*v <logFile>` and resolves with its exit code. Waits and runs it again while another
 * installation holds the Windows Installer mutex (exit code 1618), which a Windows update or another test can do on a CI runner.
 */
export async function runMsiexec(args: ReadonlyArray<string>, logFile: string, timeoutMs = 5 * 60 * 1000): Promise<MsiexecResult> {
  const allArgs = [...args, "/qn", "/norestart", "/l*v", logFile]
  let code: number | null = null
  for (let attempt = 0; attempt < 12; attempt++) {
    code = await runWindowsInstaller("msiexec.exe", allArgs, timeoutMs)
    if (code !== MSIEXEC_ALREADY_RUNNING) {
      break
    }
    console.log(`msiexec ${args.join(" ")}: another installation is in progress (1618), retrying in 10 s`)
    await new Promise(resolve => setTimeout(resolve, 10 * 1000))
  }
  return { args: allArgs, code, logFile }
}

/** What an msiexec run did, with the tail of its log: the message of the assertion on its exit code. */
export async function describeMsiexecResult(result: MsiexecResult): Promise<string> {
  return `msiexec ${result.args.join(" ")} exited with code ${result.code}. Tail of ${result.logFile}:\n${await readMsiLogTail(result.logFile)}`
}

/**
 * Parses what the script of {@link queryMsiUninstallEntries} prints. Windows PowerShell 5.1 prints a single-element array as a
 * bare object in some hosts and nothing for an empty one, so all three shapes are accepted.
 */
export function parseMsiUninstallEntries(json: string): Array<MsiUninstallEntry> {
  const text = json.trim()
  if (text.length === 0) {
    return []
  }
  const parsed: unknown = JSON.parse(text)
  const items = parsed == null ? [] : Array.isArray(parsed) ? parsed : [parsed]
  return items.map(item => {
    const { hive, productCode, displayName, displayVersion } = item as Record<string, unknown>
    if ((hive !== "HKLM" && hive !== "HKLM32" && hive !== "HKCU") || typeof productCode !== "string" || typeof displayName !== "string") {
      throw new Error(`Unexpected Uninstall registry entry: ${JSON.stringify(item)}`)
    }
    return { hive, productCode, displayName, displayVersion: typeof displayVersion === "string" ? displayVersion : null }
  })
}

const QUERY_UNINSTALL_ENTRIES_SCRIPT = [
  "$roots = @(",
  "  @{ hive = 'HKLM'; path = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall' },",
  "  @{ hive = 'HKLM32'; path = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' },",
  "  @{ hive = 'HKCU'; path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' }",
  ")",
  "$entries = @()",
  "foreach ($root in $roots) {",
  "  foreach ($key in @(Get-ChildItem -LiteralPath $root.path -ErrorAction SilentlyContinue)) {",
  "    $values = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue",
  "    if ($null -ne $values -and $values.DisplayName -eq $env:EB_MSI_DISPLAY_NAME) {",
  "      $entries += [pscustomobject]@{ hive = $root.hive; productCode = $key.PSChildName; displayName = $values.DisplayName; displayVersion = $values.DisplayVersion }",
  "    }",
  "  }",
  "}",
  "ConvertTo-Json -InputObject @($entries) -Compress",
].join("\n")

// -EncodedCommand (base64 of UTF-16LE): the script reaches PowerShell whatever the quoting rules of the command line are
function runPowerShell(script: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8",
    env,
    timeout: 2 * 60 * 1000,
  })
}

/**
 * The Uninstall registry keys whose DisplayName is `displayName` (the MSI ProductName), per-machine and per-user. A major upgrade
 * that works leaves one; a product installed twice (e.g. with a different UpgradeCode) shows up as two.
 */
export function queryMsiUninstallEntries(displayName: string): Array<MsiUninstallEntry> {
  return parseMsiUninstallEntries(runPowerShell(QUERY_UNINSTALL_ENTRIES_SCRIPT, { ...process.env, EB_MSI_DISPLAY_NAME: displayName }))
}

/** What an install test needs to know about the Windows session it runs in, as {@link queryWindowsSession} finds it. */
export interface WindowsSession {
  /** Whether the process has the Administrators group enabled: `msiexec /qn` cannot ask for elevation, so a per-machine install needs it. */
  readonly elevated: boolean
  /** DesktopFolder of a per-user installation: the Desktop of the user, wherever it is redirected to. */
  readonly desktop: string
  /** DesktopFolder of a per-machine installation: the Desktop of all users. */
  readonly commonDesktop: string
}

/** Parses what the script of {@link queryWindowsSession} prints. */
export function parseWindowsSession(json: string): WindowsSession {
  // trim: also removes a byte order mark, which JSON.parse does not accept
  const { elevated, desktop, commonDesktop } = JSON.parse(json.trim()) as Record<string, unknown>
  if (typeof elevated !== "boolean" || typeof desktop !== "string" || desktop.length === 0 || typeof commonDesktop !== "string" || commonDesktop.length === 0) {
    throw new Error(`Unexpected Windows session: ${json.trim()}`)
  }
  return { elevated, desktop, commonDesktop }
}

const QUERY_WINDOWS_SESSION_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()",
  "$session = [pscustomobject]@{",
  "  elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  "  desktop = [Environment]::GetFolderPath('DesktopDirectory')",
  "  commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')",
  "}",
  "ConvertTo-Json -InputObject $session -Compress",
].join("\n")

export function queryWindowsSession(): WindowsSession {
  return parseWindowsSession(runPowerShell(QUERY_WINDOWS_SESSION_SCRIPT))
}

/**
 * Silently uninstalls every registered product named `displayName` by its ProductCode, so that neither a failed test nor an
 * aborted earlier run leaves an installation behind. A product that does not uninstall is reported, not thrown: this runs in
 * `finally` blocks, where it must not replace the error of the test. Logs go to `logDir`.
 */
export async function uninstallMsiProducts(displayName: string, logDir: string): Promise<void> {
  let entries: Array<MsiUninstallEntry>
  try {
    entries = queryMsiUninstallEntries(displayName)
  } catch (error: any) {
    console.warn(`Cannot list the installed "${displayName}" products: ${error.message}`)
    return
  }
  for (const [index, entry] of entries.entries()) {
    try {
      const result = await runMsiexec(["/x", entry.productCode], path.join(logDir, `cleanup-${Date.now()}-${index}.log`))
      if (result.code !== 0) {
        console.warn(await describeMsiexecResult(result))
      }
    } catch (error: any) {
      console.warn(`Cannot uninstall ${entry.productCode} ("${displayName}"): ${error.message}`)
    }
  }
}
