import { execFileSync } from "child_process"
import { readFile, writeFile } from "fs/promises"
import * as path from "path"
import { runWindowsInstaller } from "../updater/blackboxInstallWindows"

/** ERROR_INSTALL_ALREADY_RUNNING: Windows Installer runs one installation at a time on a machine. */
const MSIEXEC_ALREADY_RUNNING = 1618

export interface MsiexecResult {
  readonly args: ReadonlyArray<string>
  readonly code: number | null
  /** null: the command line has no `/l*v`, as {@link runMsiexecAsIs} runs it */
  readonly logFile: string | null
}

/** An MSI product in an Uninstall registry key ("Apps & features"), as {@link queryMsiUninstallEntries} finds it. */
export interface MsiUninstallEntry {
  /**
   * HKLM: the 64-bit view, where Windows Installer registers an x64 product, per-machine or per-user. HKLM32: WOW6432Node.
   * HKCU: the key of the user (of LocalSystem when {@link queryMsiUninstallEntries} is asked for "system"), which Windows
   * Installer did not write for either scope in the elevated session of the GitHub runner.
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

/** What Windows Installer logs when it decides not to install a file, or finds one in use by a running process. */
const SKIPPED_OR_IN_USE_LINE = /Disallowing installation|Won't Overwrite|RESTART MANAGER|in use|requires? a (?:system )?(?:reboot|restart)|ReplacedInUseFiles|SystemReboot/i

/**
 * The lines of an msiexec log that tell why an installed file is not the expected one: a component or a file that was not
 * installed, a file in use, and every line that names one of `fileNames`. At most `limit` lines, without the property dump. Never
 * throws: a missing log is reported as text.
 */
export async function readMsiLogFileLines(logFile: string, fileNames: ReadonlyArray<string>, limit = 150): Promise<string> {
  let log: string
  try {
    log = decodeMsiLog(await readFile(logFile))
  } catch (error: any) {
    return `(no msiexec log at ${logFile}: ${error.code ?? error.message})`
  }
  const lines = log.split(/\r?\n/).filter(line => !PROPERTY_DUMP_LINE.test(line) && (SKIPPED_OR_IN_USE_LINE.test(line) || fileNames.some(it => line.includes(it))))
  return lines.length <= limit ? lines.join("\n") : `${lines.slice(0, limit).join("\n")}\n[... ${lines.length - limit} more lines]`
}

/**
 * The account msiexec runs as. "current": the account of the test process. "system": LocalSystem, as a device management tool or
 * a Group Policy startup script runs it, through a scheduled task (see {@link runAsSystem}).
 */
export type MsiexecAccount = "current" | "system"

/**
 * Runs `msiexec <args> /qn /norestart /l*v <logFile>` as `account` and resolves with its exit code. Waits and runs it again while
 * another installation holds the Windows Installer mutex (exit code 1618), which a Windows update or another test can do on a CI runner.
 */
export async function runMsiexec(
  args: ReadonlyArray<string>,
  logFile: string,
  timeoutMs = 5 * 60 * 1000,
  account: MsiexecAccount = "current"
): Promise<MsiexecResult & { readonly logFile: string }> {
  const allArgs = [...args, "/qn", "/norestart", "/l*v", logFile]
  return { args: allArgs, code: await runMsiexecUntilNotBusy(allArgs, timeoutMs, account), logFile }
}

/**
 * Runs `msiexec <args>` as `account`, with no argument added: no `/norestart` and no log. A device management tool runs an MSI that
 * way, e.g. Intune a line-of-business MSI as SYSTEM with `/i <file> /q` (install) and `/x <ProductCode> /q` (uninstall). Waits for
 * another installation (1618) like {@link runMsiexec}.
 */
export async function runMsiexecAsIs(args: ReadonlyArray<string>, timeoutMs = 5 * 60 * 1000, account: MsiexecAccount = "current"): Promise<MsiexecResult> {
  return { args: [...args], code: await runMsiexecUntilNotBusy(args, timeoutMs, account), logFile: null }
}

async function runMsiexecUntilNotBusy(args: ReadonlyArray<string>, timeoutMs: number, account: MsiexecAccount): Promise<number | null> {
  let code: number | null = null
  for (let attempt = 0; attempt < 12; attempt++) {
    code = account === "system" ? runAsSystem("msiexec.exe", args, timeoutMs) : await runWindowsInstaller("msiexec.exe", args, timeoutMs)
    if (code !== MSIEXEC_ALREADY_RUNNING) {
      break
    }
    console.log(`msiexec ${args.join(" ")}: another installation is in progress (1618), retrying in 10 s`)
    await new Promise(resolve => setTimeout(resolve, 10 * 1000))
  }
  return code
}

/** What an msiexec run did, with the tail of its log: the message of the assertion on its exit code. */
export async function describeMsiexecResult(result: MsiexecResult): Promise<string> {
  const summary = `msiexec ${result.args.join(" ")} exited with code ${result.code}.`
  return result.logFile == null ? `${summary} (no log: the command line has no /l*v)` : `${summary} Tail of ${result.logFile}:\n${await readMsiLogTail(result.logFile)}`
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

/** The registry key of LocalSystem (SID S-1-5-18), which HKCU is for a program that runs as SYSTEM. */
const LOCAL_SYSTEM_USER_KEY = "Registry::HKEY_USERS\\S-1-5-18"

const QUERY_UNINSTALL_ENTRIES_SCRIPT = [
  "$roots = @(",
  "  @{ hive = 'HKLM'; path = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall' },",
  "  @{ hive = 'HKLM32'; path = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' },",
  "  @{ hive = 'HKCU'; path = $env:EB_MSI_USER_UNINSTALL_KEY }",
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
function runPowerShell(script: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 2 * 60 * 1000): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8",
    env,
    timeout: timeoutMs,
  })
}

/**
 * The command line of `args` as the C runtime (and msiexec) splits it again: an argument that is empty or has a space, a
 * tab or a quote is quoted, a quote in it is escaped, and so are the backslashes before a quote or before the closing quote.
 */
export function windowsCommandLine(args: ReadonlyArray<string>): string {
  return args
    .map(arg => {
      if (arg.length > 0 && !/[\s"]/.test(arg)) {
        return arg
      }
      const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")
      return `"${escaped}"`
    })
    .join(" ")
}

/**
 * Parses what the script of {@link runAsSystem} prints: the LastTaskResult of the task, which is the exit code of the program when
 * it ran, or an HRESULT of the Task Scheduler when it could not start it.
 */
export function parseScheduledTaskResult(json: string): number {
  const { lastTaskResult } = JSON.parse(json.trim()) as Record<string, unknown>
  if (typeof lastTaskResult !== "number" || !Number.isInteger(lastTaskResult)) {
    throw new Error(`Unexpected scheduled task result: ${json.trim()}`)
  }
  return lastTaskResult
}

// A task without a trigger, started on demand. 267009 (0x41301, SCHED_S_TASK_RUNNING) and 267011 (0x41303,
// SCHED_S_TASK_HAS_NOT_RUN) mean that the program has not ended yet: until then the task is not done.
const RUN_AS_SYSTEM_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$name = $env:EB_TASK_NAME",
  "$timeout = [int]$env:EB_TASK_TIMEOUT_SECONDS",
  "$action = New-ScheduledTaskAction -Execute $env:EB_TASK_FILE -Argument $env:EB_TASK_ARGUMENTS",
  "$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
  // the limit of the task starts before $deadline and outlasts it, so the script stops the task and reports a timeout as one,
  // not Task Scheduler with a termination code that would read as the exit code of msiexec
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds ($timeout + 60))",
  "Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings -Force | Out-Null",
  "try {",
  "  Start-ScheduledTask -TaskName $name",
  "  $deadline = (Get-Date).AddSeconds($timeout)",
  "  while ($true) {",
  "    Start-Sleep -Milliseconds 500",
  "    $state = (Get-ScheduledTask -TaskName $name).State",
  "    $result = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult",
  "    if ($state -eq 'Ready' -and $result -ne 267009 -and $result -ne 267011) { break }",
  "    if ((Get-Date) -gt $deadline) {",
  "      Stop-ScheduledTask -TaskName $name",
  '      throw "$($env:EB_TASK_FILE) $($env:EB_TASK_ARGUMENTS) did not end within $timeout s as SYSTEM (state $state, LastTaskResult $result)"',
  "    }",
  "  }",
  "  ConvertTo-Json -InputObject ([pscustomobject]@{ lastTaskResult = [long]$result }) -Compress",
  "} finally {",
  "  Unregister-ScheduledTask -TaskName $name -Confirm:$false",
  "}",
].join("\n")

/**
 * Runs `file args` as LocalSystem and returns its exit code: registers a scheduled task with the SYSTEM principal (`schtasks /ru
 * SYSTEM` would do the same), starts it, waits for it to end and deletes it. Needs an elevated session. The program runs in
 * session 0, without a window and with the environment of SYSTEM: its paths must be absolute.
 */
function runAsSystem(file: string, args: ReadonlyArray<string>, timeoutMs: number): number {
  const timeoutSeconds = Math.ceil(timeoutMs / 1000)
  const output = runPowerShell(
    RUN_AS_SYSTEM_SCRIPT,
    {
      ...process.env,
      EB_TASK_NAME: `electron-builder-test-${process.pid}-${Date.now()}`,
      EB_TASK_FILE: file,
      EB_TASK_ARGUMENTS: windowsCommandLine(args),
      EB_TASK_TIMEOUT_SECONDS: String(timeoutSeconds),
    },
    // the script stops the task at its own deadline, and Task Scheduler 60 s after it; this one is for PowerShell itself
    (timeoutSeconds + 120) * 1000
  )
  return parseScheduledTaskResult(output)
}

/**
 * The Uninstall registry keys whose DisplayName is `displayName` (the MSI ProductName), per-machine and per-user. A major upgrade
 * that works leaves one; a product installed twice (e.g. with a different UpgradeCode) shows up as two.
 * `account` is the user whose own Uninstall key (hive "HKCU") is read: the current user's, or that of LocalSystem
 * (HKEY_USERS\S-1-5-18), where a per-user product that SYSTEM installed can be registered and the current user's HKCU never shows it.
 */
export function queryMsiUninstallEntries(displayName: string, account: MsiexecAccount = "current"): Array<MsiUninstallEntry> {
  return parseMsiUninstallEntries(
    runPowerShell(QUERY_UNINSTALL_ENTRIES_SCRIPT, {
      ...process.env,
      EB_MSI_DISPLAY_NAME: displayName,
      EB_MSI_USER_UNINSTALL_KEY: `${account === "system" ? LOCAL_SYSTEM_USER_KEY : "HKCU:"}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`,
    })
  )
}

/** What Windows does with a file at its next start: it renames `from` to `to`, or deletes it when `to` is null. */
export interface PendingFileRename {
  readonly from: string
  readonly to: string | null
}

/**
 * Parses what the script of {@link queryPendingFileRenames} prints: the strings of the PendingFileRenameOperations value, which
 * alternate between a file and its new name, empty for a deletion. A name starts with `\??\`, after a `!` if it replaces a file, or
 * after `*1` or the like, which newer Windows versions write.
 */
export function parsePendingFileRenames(json: string): Array<PendingFileRename> {
  const names = JSON.parse(json.trim()) as Array<string>
  const toPath = (name: string) => name.replace(/^(?:\*\d+|!)*\\\?\?\\/, "")
  const result: Array<PendingFileRename> = []
  for (let i = 0; i < names.length; i += 2) {
    const to = names[i + 1] ?? ""
    result.push({ from: toPath(names[i]), to: to.length === 0 ? null : toPath(to) })
  }
  return result
}

/**
 * The entries of `after` that are not in `before`. Windows keeps an entry until it restarts, so an earlier installation, also one of
 * a failed first attempt of the same test, can have left some that name the same files.
 */
export function addedFileRenames(before: ReadonlyArray<PendingFileRename>, after: ReadonlyArray<PendingFileRename>): Array<PendingFileRename> {
  const known = [...before]
  return after.filter(it => {
    const index = known.findIndex(old => old.from === it.from && old.to === it.to)
    if (index === -1) {
      return true
    }
    // an entry of `before` accounts for one of `after`: a second one for the same file is new
    known.splice(index, 1)
    return false
  })
}

/** The last operation of `renames` on `file`, which decides what is there after the next start of Windows. */
function lastRename(file: string, renames: ReadonlyArray<PendingFileRename>): { readonly from: string; readonly replaces: boolean } | null {
  const isFile = (name: string | null) => name?.toLowerCase() === file.toLowerCase()
  const last = renames.findLast(it => isFile(it.from) || isFile(it.to))
  return last == null ? null : { from: last.from, replaces: isFile(last.to) }
}

/** The files of `files` that are gone after the next start of Windows: the last operation of `renames` on them takes them away. */
export function filesLostAtRestart(files: ReadonlyArray<string>, renames: ReadonlyArray<PendingFileRename>): Array<string> {
  return files.filter(file => lastRename(file, renames)?.replaces === false)
}

/** The file that takes the place of `file` at the next start of Windows, null if none does. */
export function replacementAtRestart(file: string, renames: ReadonlyArray<PendingFileRename>): string | null {
  const last = lastRename(file, renames)
  return last?.replaces === true ? last.from : null
}

const QUERY_PENDING_FILE_RENAMES_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$names = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager', 'PendingFileRenameOperations', $null)",
  "if ($null -eq $names) { $names = @() }",
  "ConvertTo-Json -InputObject ([string[]]$names) -Compress",
].join("\n")

/** What Windows does at its next start with the files that an installation found in use (MoveFileEx with MOVEFILE_DELAY_UNTIL_REBOOT). */
export function queryPendingFileRenames(): Array<PendingFileRename> {
  return parsePendingFileRenames(runPowerShell(QUERY_PENDING_FILE_RENAMES_SCRIPT))
}

/** What an install test needs to know about the Windows session it runs in, as {@link queryWindowsSession} finds it. */
export interface WindowsSession {
  /** Whether the process has the Administrators group enabled: `msiexec /qn` cannot ask for elevation, so a per-machine install needs it. */
  readonly elevated: boolean
  /** The Windows session of the process and of every program it starts. 0 is the session of services, where SYSTEM runs msiexec. */
  readonly sessionId: number
  /** DesktopFolder of a per-user installation: the Desktop of the user, wherever it is redirected to. */
  readonly desktop: string
  /** DesktopFolder of a per-machine installation: the Desktop of all users. */
  readonly commonDesktop: string
}

/** Parses what the script of {@link queryWindowsSession} prints. */
export function parseWindowsSession(json: string): WindowsSession {
  // trim: also removes a byte order mark, which JSON.parse does not accept
  const { elevated, sessionId, desktop, commonDesktop } = JSON.parse(json.trim()) as Record<string, unknown>
  if (
    typeof elevated !== "boolean" ||
    typeof sessionId !== "number" ||
    typeof desktop !== "string" ||
    desktop.length === 0 ||
    typeof commonDesktop !== "string" ||
    commonDesktop.length === 0
  ) {
    throw new Error(`Unexpected Windows session: ${json.trim()}`)
  }
  return { elevated, sessionId, desktop, commonDesktop }
}

const QUERY_WINDOWS_SESSION_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()",
  "$session = [pscustomobject]@{",
  "  elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  "  sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId",
  "  desktop = [Environment]::GetFolderPath('DesktopDirectory')",
  "  commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')",
  "}",
  "ConvertTo-Json -InputObject $session -Compress",
].join("\n")

export function queryWindowsSession(): WindowsSession {
  return parseWindowsSession(runPowerShell(QUERY_WINDOWS_SESSION_SCRIPT))
}

/**
 * Silently uninstalls every registered product named `displayName` by its ProductCode, as `account`, so that neither a failed test
 * nor an aborted earlier run leaves an installation behind. A product that does not uninstall is reported, not thrown: this runs in
 * `finally` blocks, where it must not replace the error of the test. Logs go to `logDir`.
 */
export async function uninstallMsiProducts(displayName: string, logDir: string, account: MsiexecAccount = "current"): Promise<void> {
  let entries: Array<MsiUninstallEntry>
  try {
    entries = queryMsiUninstallEntries(displayName, account)
  } catch (error: any) {
    console.warn(`Cannot list the installed "${displayName}" products: ${error.message}`)
    return
  }
  for (const [index, entry] of entries.entries()) {
    try {
      const result = await runMsiexec(["/x", entry.productCode], path.join(logDir, `cleanup-${Date.now()}-${index}.log`), undefined, account)
      if (result.code !== 0) {
        console.warn(await describeMsiexecResult(result))
      }
    } catch (error: any) {
      console.warn(`Cannot uninstall ${entry.productCode} ("${displayName}"): ${error.message}`)
    }
  }
}

/** What identifies an MSI to Windows Installer and to a device management tool, from its Property table. */
export interface MsiIdentity {
  /** a new one for every build (Product/@Id="*"): a major upgrade replaces the product with this code by one with another */
  readonly productCode: string
  /** the same for every version of a product: a major upgrade finds the installed version by it */
  readonly upgradeCode: string
  readonly productVersion: string
  /** the install scope of the package: "1" per-machine, "2" with MSIINSTALLPERUSER "1" per-user; null when it is not in the table */
  readonly allUsers: string | null
  readonly msiInstallPerUser: string | null
}

const GUID = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/

/** Parses what the script of {@link readMsiIdentity} prints: the Property table as one object. */
export function parseMsiIdentity(json: string): MsiIdentity {
  // trim: also removes a byte order mark, which JSON.parse does not accept
  const parsed: unknown = JSON.parse(json.trim())
  const properties = parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  const { ProductCode: productCode, UpgradeCode: upgradeCode, ProductVersion: productVersion, ALLUSERS: allUsers, MSIINSTALLPERUSER: msiInstallPerUser } = properties
  if (typeof productCode !== "string" || !GUID.test(productCode) || typeof upgradeCode !== "string" || !GUID.test(upgradeCode) || typeof productVersion !== "string") {
    throw new Error(`Unexpected MSI Property table: ${json.trim()}`)
  }
  return {
    productCode,
    upgradeCode,
    productVersion,
    allUsers: typeof allUsers === "string" ? allUsers : null,
    msiInstallPerUser: typeof msiInstallPerUser === "string" ? msiInstallPerUser : null,
  }
}

// WindowsInstaller.Installer has no type library that PowerShell can bind to, so its members are called through InvokeMember.
// OpenDatabase mode 0: msiOpenDatabaseModeReadOnly.
const READ_MSI_PROPERTIES_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "function Invoke-Member($target, [string]$name, [string]$kind, [object[]]$arguments) { $target.GetType().InvokeMember($name, $kind, $null, $target, $arguments) }",
  "$installer = New-Object -ComObject WindowsInstaller.Installer",
  "$database = Invoke-Member $installer 'OpenDatabase' 'InvokeMethod' @($env:EB_MSI_FILE, 0)",
  "$view = Invoke-Member $database 'OpenView' 'InvokeMethod' @('SELECT `Property`, `Value` FROM `Property`')",
  "Invoke-Member $view 'Execute' 'InvokeMethod' $null | Out-Null",
  "$properties = [ordered]@{}",
  "while ($true) {",
  "  $record = Invoke-Member $view 'Fetch' 'InvokeMethod' $null",
  "  if ($null -eq $record) { break }",
  "  $properties[(Invoke-Member $record 'StringData' 'GetProperty' @(1))] = Invoke-Member $record 'StringData' 'GetProperty' @(2)",
  "}",
  "Invoke-Member $view 'Close' 'InvokeMethod' $null | Out-Null",
  "ConvertTo-Json -InputObject ([pscustomobject]$properties) -Compress",
].join("\n")

/** The ProductCode, the UpgradeCode, the ProductVersion and the install scope of the MSI `file`, read from its Property table. */
export function readMsiIdentity(file: string): MsiIdentity {
  return parseMsiIdentity(runPowerShell(READ_MSI_PROPERTIES_SCRIPT, { ...process.env, EB_MSI_FILE: file }))
}

/**
 * A detection rule that decides whether an app is installed, evaluated as SYSTEM in the 64-bit view of the registry and of the
 * file system. Intune detects a line-of-business MSI by its product code (the MDM agent, through the EnterpriseDesktopAppManagement
 * CSP); the file and registry rules model the detection rules an admin sets for a Win32 app, which the Intune Management Extension
 * evaluates. Versions are compared as System.Version, a field that is not there counting as 0, which may not be exactly how Intune
 * compares them.
 * - msiProductCode: the MSI product code is installed (MsiQueryProductState: INSTALLSTATE_DEFAULT), and, when `productVersion`
 *   is given, its ProductVersion equals it.
 * - fileVersion: the file exists and its version (the fixed file info of its version resource) equals `version`.
 * - registryValue: the HKEY_LOCAL_MACHINE key `keyPath` has the value `valueName`, and it equals `version`.
 */
export type IntuneDetectionRule =
  | { readonly type: "msiProductCode"; readonly productCode: string; readonly productVersion?: string }
  | { readonly type: "fileVersion"; readonly path: string; readonly version: string }
  | { readonly type: "registryValue"; readonly keyPath: string; readonly valueName: string; readonly version: string }

const DETECTION_SCRIPT = [
  "param([string]$RulesFile, [string]$ResultFile)",
  "$ErrorActionPreference = 'Stop'",
  "function Invoke-Member($target, [string]$name, [string]$kind, [object[]]$arguments) { $target.GetType().InvokeMember($name, $kind, $null, $target, $arguments) }",
  // a field that is not there counts as 0: 1.0.0 equals 1.0.0.0
  "function ConvertTo-FullVersion([string]$text) {",
  "  $version = $null",
  "  if (-not [version]::TryParse($text, [ref]$version)) { return $null }",
  "  return New-Object version $version.Major, $version.Minor, ([math]::Max($version.Build, 0)), ([math]::Max($version.Revision, 0))",
  "}",
  "function Test-VersionEquals([string]$actual, [string]$expected) {",
  "  $actualVersion = ConvertTo-FullVersion $actual",
  "  $expectedVersion = ConvertTo-FullVersion $expected",
  "  return $null -ne $actualVersion -and $null -ne $expectedVersion -and $actualVersion -eq $expectedVersion",
  "}",
  // Windows PowerShell 5.1 writes a JSON array to the pipeline as one object: @(ConvertFrom-Json ...) would be one item that holds
  // every rule. Assigned first, $rules is the array itself (PowerShell 7 enumerates it), and @() keeps a single rule an array.
  "$rules = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $RulesFile -Raw -Encoding UTF8)",
  "$installer = New-Object -ComObject WindowsInstaller.Installer",
  "$results = @()",
  "foreach ($rule in @($rules)) {",
  "  $detected = $false",
  "  switch ($rule.type) {",
  "    'msiProductCode' {",
  // INSTALLSTATE_DEFAULT (5): installed for the account that asks, here SYSTEM; -1 (unknown) for a product that is not
  "      $detected = (Invoke-Member $installer 'ProductState' 'GetProperty' @($rule.productCode)) -eq 5",
  "      if ($detected -and $null -ne $rule.productVersion) {",
  "        $detected = Test-VersionEquals (Invoke-Member $installer 'ProductInfo' 'GetProperty' @($rule.productCode, 'VersionString')) $rule.productVersion",
  "      }",
  "    }",
  "    'fileVersion' {",
  "      if (Test-Path -LiteralPath $rule.path -PathType Leaf) {",
  "        $info = (Get-Item -LiteralPath $rule.path).VersionInfo",
  "        $detected = Test-VersionEquals ('{0}.{1}.{2}.{3}' -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart) $rule.version",
  "      }",
  "    }",
  "    'registryValue' {",
  "      $key = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64').OpenSubKey($rule.keyPath)",
  "      if ($null -ne $key) {",
  "        try { $detected = Test-VersionEquals ([string]$key.GetValue($rule.valueName)) $rule.version } finally { $key.Close() }",
  "      }",
  "    }",
  '    default { throw "Unknown detection rule type: $($rule.type)" }',
  "  }",
  "  $results += [bool]$detected",
  "}",
  "Set-Content -LiteralPath $ResultFile -Value (ConvertTo-Json -InputObject @($results) -Compress) -Encoding UTF8",
].join("\r\n")

/** Parses the result file of {@link evaluateIntuneDetectionRules}: one boolean per rule, in the order of the rules. */
export function parseDetectionResults(json: string, ruleCount: number): Array<boolean> {
  // trim: also removes the byte order mark that Set-Content -Encoding UTF8 writes
  const parsed: unknown = JSON.parse(json.trim())
  const results = Array.isArray(parsed) ? parsed : [parsed]
  if (results.length !== ruleCount || !results.every(it => typeof it === "boolean")) {
    throw new Error(`Unexpected detection results for ${ruleCount} rules: ${json.trim()}`)
  }
  return results as Array<boolean>
}

function windowsPowerShellExe(): string {
  return path.win32.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

/**
 * Evaluates `rules` as SYSTEM, as Intune does, and returns whether each one detects the app. The script,
 * the rules and the result are files in `workDir`, which SYSTEM can read and write: the command line of the scheduled task stays
 * short. Throws when PowerShell does not exit with 0, so that a script error never reads as "not detected".
 */
export async function evaluateIntuneDetectionRules(rules: ReadonlyArray<IntuneDetectionRule>, workDir: string): Promise<Array<boolean>> {
  const scriptFile = path.join(workDir, "detect.ps1")
  const rulesFile = path.join(workDir, "rules.json")
  const resultFile = path.join(workDir, "result.json")
  // a BOM: Windows PowerShell 5.1 reads a script without one in the ANSI code page
  await writeFile(scriptFile, `\uFEFF${DETECTION_SCRIPT}`, "utf8")
  await writeFile(rulesFile, JSON.stringify(rules), "utf8")
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile, rulesFile, resultFile]
  const code = runAsSystem(windowsPowerShellExe(), args, 2 * 60 * 1000)
  if (code !== 0) {
    throw new Error(`The detection script exited with code ${code} as SYSTEM: ${windowsCommandLine(args)}`)
  }
  return parseDetectionResults(await readFile(resultFile, "utf8"), rules.length)
}
