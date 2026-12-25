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
export async function runMsiexec(args: ReadonlyArray<string>, logFile: string, timeoutMs = 5 * 60 * 1000, account: MsiexecAccount = "current"): Promise<MsiexecResult> {
  const allArgs = [...args, "/qn", "/norestart", "/l*v", logFile]
  let code: number | null = null
  for (let attempt = 0; attempt < 12; attempt++) {
    code = account === "system" ? runAsSystem("msiexec.exe", allArgs, timeoutMs) : await runWindowsInstaller("msiexec.exe", allArgs, timeoutMs)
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
