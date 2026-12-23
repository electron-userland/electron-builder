import { ParallelsVmManager } from "app-builder-lib/internal"
import { execFileSync, ExecFileSyncOptions, execSync, spawn } from "child_process"
import { randomUUID } from "crypto"
import { Arch } from "electron-builder"
import { existsSync, outputFile, readFile, remove } from "fs-extra"
import { rm } from "fs/promises"
import { homedir, tmpdir } from "os"
import path from "path"
import { createLocalServer, getParallelsHostIP, sha256File, toVmHomePath } from "../helpers/launchAppCrossPlatform"

// ─── native Windows ───────────────────────────────────────────────────────────

/** File name of the NSIS installer of the blackbox builds (`nsis.artifactName`, inherited by nsis-web), which is also its process image name. */
export const NSIS_INSTALLER_IMAGE_NAME = "TestApp Setup.exe"
/** The helper electron-updater starts the installer of an update that needs administrator rights through; it exits once it started it. */
export const ELEVATE_IMAGE_NAME = "elevate.exe"
/** The copy of the installed version's uninstaller that an NSIS installer runs before it installs over it (see installUtil.nsh). */
export const OLD_UNINSTALLER_IMAGE_NAME = "old-uninstaller.exe"
/** The installed version's uninstaller, which an NSIS installer runs in place when its copy (OLD_UNINSTALLER_IMAGE_NAME) does not start. */
export const UNINSTALLER_IMAGE_NAME = "Uninstall TestApp.exe"
/** `updaterCacheDirName` of the test app: the directory below %LOCALAPPDATA% where an nsis-web installer stores the package it installed. */
export const UPDATER_STORE_DIR_NAME = "testapp-updater"

export function windowsLocalAppData(): string {
  return process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local")
}

/** Removes `file` (a directory too); fails when it is still there, e.g. because the app or an installer still holds it. */
export async function removeWindowsPath(file: string): Promise<void> {
  // retries: Defender or the Search indexer can hold a handle for a moment (see vitest-tmpdir.ts)
  await rm(file, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  if (existsSync(file)) {
    throw new Error(`${file} could not be removed`)
  }
}

/**
 * Removes the updater cache of the test app (`%LOCALAPPDATA%\testapp`, used when the served update config has no
 * `updaterCacheDirName`) and its package store (`%LOCALAPPDATA%\testapp-updater`). The uninstaller keeps both and all Windows
 * blackbox tests share them, so a test that asserts their content clears them first. No-op off Windows.
 */
export async function clearWindowsUpdaterCaches(): Promise<void> {
  if (process.platform !== "win32") {
    return
  }
  for (const imageName of [NSIS_INSTALLER_IMAGE_NAME, "TestApp.exe"]) {
    try {
      execFileSync("taskkill", ["/F", "/T", "/IM", imageName], { stdio: "ignore" })
    } catch {
      // no matching process
    }
  }
  await new Promise(resolve => setTimeout(resolve, 1000))
  for (const dirName of ["testapp", UPDATER_STORE_DIR_NAME]) {
    await removeWindowsPath(path.join(windowsLocalAppData(), dirName))
  }
}

/**
 * Waits until no process with an image name of `imageNames` runs anymore, e.g. until a detached update installer has finished, polling
 * tasklist every second. Resolves with when each image of `imageNames` and `watchedImageNames` was last seen running, in ms after the wait
 * began; an image that was not seen running has no entry. Fails after `timeoutMs`, naming the images of both that still run.
 */
export async function waitForWindowsProcessExit(
  imageNames: string | ReadonlyArray<string>,
  timeoutMs = 2 * 60 * 1000,
  watchedImageNames: ReadonlyArray<string> = []
): Promise<Map<string, number>> {
  const awaited = typeof imageNames === "string" ? [imageNames] : imageNames
  const start = Date.now()
  const lastSeenMs = new Map<string, number>()
  for (;;) {
    // one CSV row per process, which quotes its image name
    const processes = execFileSync("tasklist", ["/NH", "/FO", "CSV"], { encoding: "utf8" }).toLowerCase()
    const elapsedMs = Date.now() - start
    const isRunning = (imageName: string) => processes.includes(`"${imageName.toLowerCase()}"`)
    for (const imageName of [...awaited, ...watchedImageNames]) {
      if (isRunning(imageName)) {
        lastSeenMs.set(imageName, elapsedMs)
      }
    }
    const stillRunning = awaited.filter(isRunning)
    if (stillRunning.length === 0) {
      return lastSeenMs
    }
    if (elapsedMs > timeoutMs) {
      throw new Error(`${[...stillRunning, ...watchedImageNames.filter(isRunning)].join(", ")} is still running after ${timeoutMs} ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

/**
 * Runs an installer and resolves with its exit code. Asynchronous, unlike `execFileSync`, so an installer can download from a
 * server of this process; the installer and its child processes are killed after `timeoutMs`.
 */
export function runWindowsInstaller(file: string, args: ReadonlyArray<string>, timeoutMs = 5 * 60 * 1000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { stdio: "ignore", windowsHide: true })
    const timer = setTimeout(() => {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" })
      } catch {
        // exited in the meantime
      }
      reject(new Error(`${path.basename(file)} ${args.join(" ")} did not exit within ${timeoutMs} ms`))
    }, timeoutMs)
    child.once("error", error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("exit", code => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/** Where a per-machine NSIS installer puts the x64 test app: `%ProgramFiles%\TestApp` (the 64-bit Program Files, also for a 32-bit process). */
export function windowsPerMachineInstallDir(): string {
  return path.join(process.env["ProgramW6432"] ?? process.env["ProgramFiles"] ?? "C:\\Program Files", "TestApp")
}

/** Where a per-user NSIS installer puts the test app: `%LOCALAPPDATA%\Programs\TestApp`. */
export function windowsPerUserInstallDir(): string {
  return path.join(windowsLocalAppData(), "Programs", "TestApp")
}

/**
 * The string value `name` of the registry key `key` (`HKLM\Software\…`) in the 64-bit view, which the NSIS installer of an x64 app
 * writes; null without the key or the value.
 */
export function readWindowsRegistryValue(key: string, name: string): string | null {
  let output: string
  try {
    output = execFileSync("reg", ["query", key, "/v", name, "/reg:64"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {
    // reg exits with 1 when the key or the value does not exist
    return null
  }
  // `    DisplayVersion    REG_SZ    1.0.1`
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_(?:EXPAND_)?SZ(?:\s{4}(.*))?$/.exec(line)
    if (match != null && match[1].toLowerCase() === name.toLowerCase()) {
      return match[2] ?? ""
    }
  }
  return null
}

/** The `resources/package-type` marker the NSIS installer writes next to the installed app: "nsis" or "nsis-web" (no newline). */
export function readInstalledPackageType(appPath: string): Promise<string> {
  return readFile(path.join(path.dirname(appPath), "resources", "package-type"), "utf8")
}

/** What the install directory of `appPath` holds, for the failure message of a test whose installed app did not update. */
export async function describeWindowsInstallDir(appPath: string): Promise<string> {
  const dir = path.dirname(appPath)
  const state = (name: string) => `  ${name}: ${existsSync(path.join(dir, name)) ? "present" : "absent"}`
  const packageType = await readInstalledPackageType(appPath).catch(() => null)
  const lines = [
    `Install directory ${dir}:`,
    state(path.basename(appPath)),
    state("Uninstall TestApp.exe"),
    `  resources\\package-type: ${packageType == null ? "absent" : JSON.stringify(packageType)}`,
  ]
  if (!existsSync(appPath) && !existsSync(path.join(dir, "Uninstall TestApp.exe"))) {
    lines.push("  No app files in the install directory (neither TestApp.exe nor the uninstaller).")
  }
  // nsis.installerDebugLogging: the old version's uninstaller and the installer log there, in UTF-16LE without a BOM (a Unicode NSIS, the
  // default and every blackbox build, writes its text as it is)
  const installLog = await readFile(path.join(dir, "install.log")).catch(() => null)
  if (installLog != null) {
    lines.push(`  install.log:\n${installLog.toString("utf16le")}`)
  }
  return lines.join("\n")
}

/**
 * Runs an installer or uninstaller with execFileSync. Its failure names it with its exit status (or the code of an error such as ETIMEDOUT)
 * and how long it ran: a line logged right before it started reaches the log only after it exited, because vitest flushes the console
 * output of a test in a microtask.
 */
function execInstallerSync(file: string, args: ReadonlyArray<string>, options: ExecFileSyncOptions): void {
  const start = Date.now()
  try {
    execFileSync(file, args, options)
  } catch (e: any) {
    throw new Error(`${file} ${args.join(" ")} failed with status ${e.status ?? e.code} after ${Date.now() - start} ms`, { cause: e })
  }
}

/**
 * Native Windows: stops a running installer (`installerImageName`), silently uninstalls a per-user TestApp and waits until its
 * files are gone, then removes `pathsToRemove` (e.g. the package a web installer stored).
 */
export async function resetWindowsNativeInstall(installerImageName: string, pathsToRemove: ReadonlyArray<string> = []): Promise<void> {
  try {
    execFileSync("taskkill", ["/F", "/T", "/IM", installerImageName], { stdio: "ignore" })
    await new Promise(resolve => setTimeout(resolve, 1000))
  } catch {
    // no matching process
  }

  const installDir = windowsPerUserInstallDir()
  const appExe = path.join(installDir, "TestApp.exe")
  const uninstaller = path.join(installDir, "Uninstall TestApp.exe")
  if (existsSync(uninstaller)) {
    console.log("Uninstalling", uninstaller)
    execInstallerSync(uninstaller, ["/S", "/C", "exit"], { stdio: "inherit", timeout: 2 * 60 * 1000 })
    // the uninstaller goes on from a copy of itself and removes its own file with the install directory
    const deadline = Date.now() + 30 * 1000
    while (existsSync(appExe) || existsSync(uninstaller)) {
      if (Date.now() > deadline) {
        throw new Error(`TestApp is still installed in ${installDir} 30 s after the uninstaller ran`)
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  for (const file of pathsToRemove) {
    await removeWindowsPath(file)
  }
}

export async function installWindowsNative(dirPath: string, perMachine: boolean): Promise<string> {
  // Kill any lingering NSIS installer processes left over from previous test retries.
  // Without this, ALLOW_ONLY_ONE_INSTALLER_INSTANCE aborts the new installer (mutex conflict),
  // and lingering mid-replacement processes cause ENOENT at the first probe launch.
  try {
    execSync('taskkill /F /IM "TestApp Setup.exe" /T', { stdio: "ignore" })
    await new Promise(resolve => setTimeout(resolve, 1000))
  } catch {
    // no matching process — expected on the first run
  }

  const localProgramsPath = perMachine ? windowsPerMachineInstallDir() : windowsPerUserInstallDir()

  // Clear any previous installation so reinstall doesn't hit the "uninstall first" prompt.
  const uninstaller = path.join(localProgramsPath, "Uninstall TestApp.exe")
  if (existsSync(uninstaller)) {
    console.log("Uninstalling", uninstaller)
    execInstallerSync(uninstaller, ["/S", "/C", "exit"], { stdio: "inherit" })
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
  // a log-enabled uninstaller (nsis.installerDebugLogging) leaves its install.log, which describeWindowsInstallDir would show for this test
  await removeWindowsPath(path.join(localProgramsPath, "install.log"))

  const installerPath = path.join(dirPath, "TestApp Setup.exe")
  console.log("Installing windows", installerPath)
  // bounded, so an installer that doesn't exit fails this step instead of running into the test timeout
  execInstallerSync(installerPath, ["/S"], { stdio: "inherit", timeout: 5 * 60 * 1000 })

  return path.join(localProgramsPath, "TestApp.exe")
}

export async function cleanupWindowsNative(perMachine?: boolean): Promise<void> {
  // Kill any lingering NSIS installer processes before running the uninstaller,
  // so the uninstaller isn't blocked by a still-running update installer holding file locks.
  try {
    execSync('taskkill /F /IM "TestApp Setup.exe" /T', { stdio: "ignore" })
    await new Promise(resolve => setTimeout(resolve, 500))
  } catch {
    // no matching process — ignore
  }

  const localProgramsPath = perMachine ? windowsPerMachineInstallDir() : windowsPerUserInstallDir()
  const uninstaller = path.join(localProgramsPath, "Uninstall TestApp.exe")
  console.log("Uninstalling", uninstaller)
  if (perMachine) {
    // Per-machine uninstall needs elevation — use Task Scheduler (RunLevel Highest, no UAC)
    const tmpScript = path.join(tmpdir(), `eb-uninstall-${randomUUID()}.ps1`)
    await outputFile(
      tmpScript,
      [
        `$u = '${uninstaller}'`,
        `if (-not (Test-Path $u)) { exit 0 }`,
        `$tn = 'EBUninstall_' + [System.Guid]::NewGuid().ToString('N')`,
        `$a = New-ScheduledTaskAction -Execute $u -Argument '/S'`,
        `$p = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -RunLevel Highest`,
        `$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 3)`,
        `Register-ScheduledTask -TaskName $tn -Action $a -Principal $p -Settings $s -Force | Out-Null`,
        `Start-ScheduledTask -TaskName $tn`,
        `$dl = [DateTime]::Now.AddMinutes(2)`,
        `while ((Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue).State -eq 'Running') {`,
        `    if ([DateTime]::Now -gt $dl) { break }`,
        `    Start-Sleep -Seconds 2`,
        `}`,
        `Unregister-ScheduledTask -TaskName $tn -Confirm:$false -ErrorAction SilentlyContinue`,
      ].join("\n")
    )
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpScript], { stdio: "inherit" })
    } finally {
      await remove(tmpScript).catch(() => {})
    }
  } else {
    execInstallerSync(uninstaller, ["/S", "/C", "exit"], { stdio: "inherit" })
  }
  await new Promise(resolve => setTimeout(resolve, 5000))
}

// ─── Parallels VM ─────────────────────────────────────────────────────────────

export async function installWindowsVm(dirPath: string, arch: Arch, vm: ParallelsVmManager, perMachine: boolean): Promise<string> {
  void arch // arch is resolved inside the VM — only used for the appPath on macOS host

  // Kill any stale installer mutex holder from a previous retry.
  try {
    await vm.exec("taskkill", ["/F", "/IM", "TestApp Setup.exe", "/T"])
    await new Promise(resolve => setTimeout(resolve, 1000))
  } catch {
    // no matching process — expected on the first run
  }

  // Query the install root once; used for uninstaller check and the final appPath.
  const installRoot = (
    await vm.exec("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      perMachine ? "[Environment]::GetFolderPath('ProgramFiles')" : "[Environment]::GetFolderPath('LocalApplicationData')",
    ])
  ).trim()
  const installSubDir = perMachine ? "TestApp" : "Programs\\TestApp"
  const uninstallerPath = `${installRoot}\\${installSubDir}\\Uninstall TestApp.exe`

  if (perMachine) {
    // Silently wipe any previous per-machine installation via direct filesystem + registry
    // removal.  Running the NSIS uninstaller as SYSTEM in Session 0 (vm.spawn / prlctl exec
    // without --current-user) causes Windows to surface "Interactive Services Detection"
    // dialogs on the interactive desktop.  Remove-Item is pure I/O — no window, no UAC.
    await vm.spawn("powershell.exe", [
      "-NonInteractive",
      "-Command",
      [
        `$d = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'TestApp'`,
        `Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue`,
        `@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall') | ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue | Where-Object { (Get-ItemProperty -Path $_.PSPath -Name DisplayName -ErrorAction SilentlyContinue).DisplayName -eq 'TestApp' } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }`,
      ].join("; "),
    ])
    await new Promise(resolve => setTimeout(resolve, 1000))
  } else {
    // Per-user uninstall runs without elevation — direct exec is fine
    try {
      await vm.exec(uninstallerPath, ["/S", "/C", "exit"])
      await new Promise(resolve => setTimeout(resolve, 5000))
    } catch {
      // no previous installation — expected on first run
    }
  }

  // Use HTTP to deliver the installer: getParallelsHostIP() returns the Mac's bridge IP
  // (e.g. 10.211.55.2) which is reachable from the VM. \\Mac\Home\ hangs on large binary reads.
  const hostIP = getParallelsHostIP()
  if (!hostIP) {
    throw new Error("Cannot determine Parallels host IP for installer delivery — no prl*/bridge* interface found")
  }
  if (!/^[\d.]+$/.test(hostIP)) {
    throw new Error(`Unsafe hostIP: ${hostIP}`)
  }

  const installerBinPath = path.join(dirPath, "TestApp Setup.exe")
  const expectedSha256 = await sha256File(installerBinPath)
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error(`Unexpected hash value: ${expectedSha256}`)
  }

  const { server: installerServer, port: installerPort } = await createLocalServer(dirPath, "0.0.0.0")
  if (!Number.isInteger(installerPort) || installerPort < 1024 || installerPort > 65535) {
    throw new Error(`Unsafe port: ${installerPort}`)
  }

  // Write the installer script to Mac home dir; the VM reads it via \\Mac\Home\ (UNC).
  // Using -File instead of -Command avoids double-quote stripping by prlctl/cmd.exe,
  // which allows the Add-Type heredoc and DllImport attributes to work correctly.
  // A small PS script file (<5 KB) reads fine from \\Mac\Home\ (only large binary reads hang).
  const scriptPath = path.join(homedir(), `.eb-nsis-${randomUUID()}.ps1`)
  const psScript = [
    `$tmpDir = $null`,
    `try {`,
    // Kill any stale installer from a previous test run — it holds the NSIS APP_GUID mutex
    `    Stop-Process -Name 'eb-setup' -Force -ErrorAction SilentlyContinue`,
    `    Start-Sleep -Seconds 1`,
    `    $tmpDir = Join-Path $env:TEMP ([Guid]::NewGuid().ToString())`,
    `    New-Item -ItemType Directory -Path $tmpDir | Out-Null`,
    `    $dest = Join-Path $tmpDir 'eb-setup.exe'`,
    `    Invoke-WebRequest -Uri 'http://${hostIP}:${installerPort}/TestApp%20Setup.exe' -OutFile $dest -UseBasicParsing`,
    `    if (-not (Test-Path $dest)) { Write-Error 'Download failed'; exit 1 }`,
    `    Write-Output ('DOWNLOAD_SIZE:' + (Get-Item $dest).Length)`,
    // Verify download integrity; hash was computed on the Mac before the HTTP server started
    `    $actualHash = (Get-FileHash $dest -Algorithm SHA256).Hash.ToLower()`,
    `    $expectedHash = '${expectedSha256}'`,
    `    if ($actualHash -ne $expectedHash) { Write-Error ('Hash mismatch: expected ' + $expectedHash + ' got ' + $actualHash); exit 1 }`,
    `    Write-Output ('HASH_OK:true')`,
    // Remove Mark-of-the-Web only after integrity is confirmed
    `    Unblock-File -Path $dest -ErrorAction SilentlyContinue`,
    `    Write-Output ('DEST_PATH:' + $dest)`,
    // For per-machine this script runs as SYSTEM (via vm.spawn / prlctl exec without --current-user)
    // so Start-Process already has full admin rights — no UAC, no Task Scheduler needed.
    `    $proc = Start-Process -FilePath $dest -ArgumentList '/S' -PassThru`,
    `    $finished = $proc.WaitForExit(180000)`,
    `    if (-not $finished) {`,
    `        $proc.Kill() | Out-Null`,
    `        Write-Error 'Installer timed out after 180s'; exit 1`,
    `    }`,
    `    Write-Output ('INSTALLER_EXIT:' + $proc.ExitCode)`,
    // NSIS one-click calls quitSuccess (SetErrorLevel 0; Quit) on success → exit 0
    `    if ($proc.ExitCode -ne 0) { Write-Error ('Installer exited with code ' + $proc.ExitCode); exit 1 }`,
    `    Start-Sleep -Seconds 3`,
    `    $installPath = Join-Path '${installRoot}' '${installSubDir}\\TestApp.exe'`,
    `    Write-Output ('APP_EXISTS:' + (Test-Path $installPath))`,
    `    if (-not (Test-Path $installPath)) { Write-Error 'App not installed at expected path'; exit 1 }`,
    `} finally {`,
    // PowerShell guarantees finally runs on all exit paths including exit 1
    `    if ($tmpDir) { Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }`,
    `}`,
  ].join("\n")

  await outputFile(scriptPath, psScript)
  const winScriptPath = toVmHomePath(scriptPath)
  try {
    // Per-machine: run as SYSTEM via vm.spawn (prlctl exec without --current-user).
    // SYSTEM has full admin rights — installs to Program Files without UAC.
    // Per-user: run as the logged-in user via vm.exec (--current-user).
    const installResult = perMachine
      ? await vm.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winScriptPath])
      : await vm.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winScriptPath], { timeout: 300000 })
    console.log("Installer output:", installResult)
  } finally {
    installerServer.close()
    await remove(scriptPath).catch(() => {})
  }

  return `${installRoot}\\${installSubDir}\\TestApp.exe`
}
