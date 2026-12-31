// Installs the MSI the `msi` target builds, with msiexec on the Windows runner (an elevated session), and checks what Windows
// Installer did with it: where the files went and that every file of the build is there, how the product is registered, what an
// upgrade (also one over the running app) and a downgrade do, and that an uninstall removes the install directory, both shortcuts and
// the registration. The msi suite (msiTestSuite.ts) compiles the same project but never installs it. The "Intune:" tests install the
// way Intune runs a line-of-business MSI (as SYSTEM, `/q` and nothing else) and evaluate detection rules as SYSTEM: the product code,
// by which Intune detects a line-of-business MSI, and the file version and registry rules an admin sets for a Win32 app (#10758).
//
// Every test builds the MSI it installs (two for an upgrade): the tmpDir fixture, which holds them, ends with the test.

import { editWindowsResources } from "app-builder-lib/internal"
import { retry } from "builder-util"
import { ChildProcess, execFileSync, spawn } from "child_process"
import { Arch, Platform } from "electron-builder"
import { existsSync } from "fs"
import { move } from "fs-extra"
import { copyFile, readdir, readFile, rm, writeFile } from "fs/promises"
import { homedir } from "os"
import * as path from "path"
import { TmpDir } from "temp-file"
import { beforeEach, ExpectStatic } from "vitest"
import { diffFileLists, FileList, FileListDiff, listFiles } from "../helpers/installedFiles"
import {
  addedFileRenames,
  decodeMsiLog,
  describeMsiexecResult,
  evaluateIntuneDetectionRules,
  filesLostAtRestart,
  IntuneDetectionRule,
  MsiexecAccount,
  MsiexecResult,
  MsiIdentity,
  MsiUninstallEntry,
  queryMsiUninstallEntries,
  queryPendingFileRenames,
  queryWindowsSession,
  readMsiIdentity,
  readMsiLogFileLines,
  replacementAtRestart,
  runMsiexec,
  runMsiexecAsIs,
  uninstallMsiProducts,
  WindowsSession,
} from "../helpers/msiexec"
import { app, EXTENDED_TIMEOUT } from "../helpers/packTester"
import { waitForWindowsProcessExit } from "../updater/blackboxInstallWindows"

// one retry for a transient failure that outlasts the 1618 loop of runMsiexec. A retry runs the whole test again, builds included,
// so a real failure takes twice as long.
const options = { retry: 1, timeout: EXTENDED_TIMEOUT } as const

const PRODUCT_CODE = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/

interface MsiProduct {
  readonly perMachine: boolean
  /** ProductName: the Uninstall DisplayName, the name of the executable and of the shortcuts, and of the per-machine install directory */
  readonly productName: string
  /** package.json `name`, which the per-user install directory is named after */
  readonly name: string
  /** the UpgradeCode is derived from it, so the versions of a product share one */
  readonly appId: string
}

// names of their own: the NSIS tests install "TestApp" into the same per-user and per-machine roots
const PER_MACHINE: MsiProduct = { perMachine: true, productName: "EB MSI E2E Machine", name: "eb-msi-e2e-machine", appId: "build.electron.test.msi.install.perMachine" }
const PER_USER: MsiProduct = { perMachine: false, productName: "EB MSI E2E User", name: "eb-msi-e2e-user", appId: "build.electron.test.msi.install.perUser" }

interface BuiltMsi {
  readonly file: string
  /** every file of the unpacked app the MSI was made from */
  readonly files: FileList
}

const ASAR = "resources/app.asar"

interface BuildOptions {
  /** DLLs added to the app directory, by name, with the file version of each */
  readonly versionedDlls?: Readonly<Record<string, string>>
  /** replaces the index.js of the fixture */
  readonly mainScript?: string
  /** msi.upgradeCode, which otherwise is derived from the appId */
  readonly upgradeCode?: string
}

interface InstallLayout {
  readonly installDir: string
  readonly exe: string
  readonly asar: string
  readonly startMenuShortcut: string
  /** createDesktopShortcut is not set, so the MSI has a shortcut in DesktopFolder too */
  readonly desktopShortcut: string
}

let cachedSession: WindowsSession | null = null

/** One PowerShell run for the file: whether the session is elevated and where its Desktop folders are. */
function windowsSession(): WindowsSession {
  if (cachedSession == null) {
    cachedSession = queryWindowsSession()
  }
  return cachedSession
}

function layoutIn(installDir: string, startMenuPrograms: string, desktop: string, product: MsiProduct): InstallLayout {
  return {
    installDir,
    exe: path.join(installDir, `${product.productName}.exe`),
    asar: path.join(installDir, "resources", "app.asar"),
    startMenuShortcut: path.join(startMenuPrograms, `${product.productName}.lnk`),
    desktopShortcut: path.join(desktop, `${product.productName}.lnk`),
  }
}

function programFiles(): string {
  return process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files"
}

/** Where a per-machine x64 MSI installs: ProgramFiles64Folder, and the Start Menu and the Desktop of all users. */
function perMachineLayout(product: MsiProduct, installDir = path.join(programFiles(), product.productName)): InstallLayout {
  return layoutIn(installDir, path.join(process.env.ProgramData ?? "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"), windowsSession().commonDesktop, product)
}

/**
 * Where a per-user MSI installs. The project names ProgramFiles64Folder for both scopes; in a per-user installation
 * (ALLUSERS=2 with MSIINSTALLPERUSER=1) Windows Installer redirects it to %LOCALAPPDATA%\Programs, and ProgramMenuFolder and
 * DesktopFolder to the Start Menu and the Desktop of the user.
 */
function perUserLayout(product: MsiProduct): InstallLayout {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local")
  const appData = process.env.APPDATA ?? path.join(homedir(), "AppData", "Roaming")
  return layoutIn(path.join(localAppData, "Programs", product.name), path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"), windowsSession().desktop, product)
}

/** The profile of LocalSystem: %LOCALAPPDATA% of a program that runs as SYSTEM is its AppData\Local. */
function systemProfile(): string {
  return path.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "config", "systemprofile")
}

/** Where a per-user MSI installs when SYSTEM runs it: %LOCALAPPDATA%\Programs of the SYSTEM profile. */
function systemProfilePrograms(): string {
  return path.join(systemProfile(), "AppData", "Local", "Programs")
}

/**
 * Adds a DLL with the version resource of `versionedDlls` for each of its names: a copy of a DLL of Electron that has no signature,
 * which an edit would break. `appVersion` goes into its version strings, so that two builds never have the same content, also when the
 * file version is the same.
 */
async function addVersionedDlls(appOutDir: string, versionedDlls: Readonly<Record<string, string>>, appVersion: string): Promise<void> {
  for (const [name, fileVersion] of Object.entries(versionedDlls)) {
    const file = path.join(appOutDir, name)
    await copyFile(path.join(appOutDir, "libEGL.dll"), file)
    await editWindowsResources({ file, versionStrings: { FileDescription: `${name} of ${appVersion}` }, fileVersion, productVersion: fileVersion })
  }
}

/** The project can be made of hard links to the fixture (USE_HARD_LINKS): writing to the file without removing it changes the fixture. */
async function replaceMainScript(projectDir: string, mainScript: string): Promise<void> {
  const file = path.join(projectDir, "index.js")
  await rm(file)
  await writeFile(file, mainScript)
}

/** Builds the MSI of `product` at `version` and keeps it, with the list of the files it packages, in the temp dir of the test. */
async function buildMsi(expect: ExpectStatic, tmpDir: TmpDir, product: MsiProduct, version: string, options: BuildOptions = {}): Promise<BuiltMsi> {
  const { versionedDlls, mainScript, upgradeCode } = options
  let built: BuiltMsi | null = null
  await app(
    expect,
    {
      targets: Platform.WINDOWS.createTarget("msi", Arch.x64),
      config: {
        appId: product.appId,
        productName: product.productName,
        extraMetadata: { name: product.name, version },
        // the fourth field of the MSI ProductVersion: otherwise taken from the BUILD_NUMBER-like variables of a CI system
        buildNumber: "0",
        msi: { perMachine: product.perMachine, ...(upgradeCode == null ? {} : { upgradeCode }) },
        ...(versionedDlls == null ? {} : { afterPack: context => addVersionedDlls(context.appOutDir, versionedDlls, version) }),
      },
    },
    {
      ...(mainScript == null ? {} : { projectDirCreated: projectDir => replaceMainScript(projectDir, mainScript) }),
      packed: async context => {
        const msiName = (await readdir(context.outDir)).find(it => it.endsWith(".msi"))
        if (msiName == null) {
          throw new Error(`no .msi in ${context.outDir}`)
        }
        // the project dir is removed when the build is done
        const file = path.join(await tmpDir.getTempDir({ prefix: `msi-${version}` }), msiName)
        await move(path.join(context.outDir, msiName), file)
        built = { file, files: await listFiles(context.getContent(Platform.WINDOWS, Arch.x64)) }
      },
    }
  )
  if (built == null) {
    throw new Error(`the build of ${product.productName} ${version} made no MSI`)
  }
  return built
}

/**
 * Runs msiexec as `account` with its verbose log in the temp dir of the test, and fails with the tail of that log unless it exits
 * with 0.
 */
async function msiexec(expect: ExpectStatic, tmpDir: TmpDir, step: string, args: ReadonlyArray<string>, account: MsiexecAccount = "current"): Promise<MsiexecResult> {
  const result = await runMsiexec(args, await tmpDir.getTempFile({ prefix: step, suffix: ".log" }), undefined, account)
  expect(result.code, await describeMsiexecResult(result)).toBe(0)
  return result
}

/**
 * The product is registered once, at `version` (ProductVersion has four fields), in `hive` when one is given. Returns its ProductCode.
 */
function expectRegistered(expect: ExpectStatic, product: MsiProduct, hive: "HKLM" | null, version: string): string {
  const entries = queryMsiUninstallEntries(product.productName)
  expect(entries).toEqual([
    { hive: hive ?? expect.stringMatching(/^HK(LM|CU)$/), productCode: expect.stringMatching(PRODUCT_CODE), displayName: product.productName, displayVersion: `${version}.0` },
  ])
  return entries[0].productCode
}

/** The files of `diff`, with what each is and should be, and what the log of `installation` says about them: an assertion message. */
async function describeFileListDiff(diff: FileListDiff, expected: FileList, actual: FileList, installation: MsiexecResult | null): Promise<string> {
  const lines = [
    ...diff.missing.map(it => `missing: ${it} (${expected.get(it)})`),
    ...diff.changed.map(it => `wrong content: ${it} (${actual.get(it)}; the build has ${expected.get(it)})`),
    ...diff.unexpected.map(it => `not in the build: ${it} (${actual.get(it)})`),
  ]
  if (installation?.logFile != null && lines.length > 0) {
    const fileNames = [...diff.missing, ...diff.changed].map(it => path.posix.basename(it))
    lines.push(`msiexec exited with ${installation.code}. Its log about files it did not install or found in use:`, await readMsiLogFileLines(installation.logFile, fileNames))
  }
  return lines.join("\n")
}

/** `installDir` has every file of the build with the content of the build, and no other. The log of `installation` explains a failure. */
async function expectFilesInstalled(expect: ExpectStatic, installDir: string, built: BuiltMsi, installation: MsiexecResult | null = null): Promise<void> {
  const installed = await listFiles(installDir)
  const diff = diffFileLists(built.files, installed)
  expect(diff, `files in ${installDir}\n${await describeFileListDiff(diff, built.files, installed, installation)}`).toEqual({ missing: [], changed: [], unexpected: [] })
}

async function expectInstalled(expect: ExpectStatic, layout: InstallLayout, built: BuiltMsi, installation: MsiexecResult | null = null): Promise<void> {
  await expectFilesInstalled(expect, layout.installDir, built, installation)
  expect(existsSync(layout.startMenuShortcut), `${layout.startMenuShortcut} is created`).toBe(true)
  expect(existsSync(layout.desktopShortcut), `${layout.desktopShortcut} is created`).toBe(true)
}

function expectRemoved(expect: ExpectStatic, product: MsiProduct, layout: InstallLayout): void {
  expect(existsSync(layout.installDir), `${layout.installDir} is removed`).toBe(false)
  expect(existsSync(layout.startMenuShortcut), `${layout.startMenuShortcut} is removed`).toBe(false)
  expect(existsSync(layout.desktopShortcut), `${layout.desktopShortcut} is removed`).toBe(false)
  expect(queryMsiUninstallEntries(product.productName)).toEqual([])
}

/**
 * Runs msiexec as SYSTEM with `args` and nothing else, the way Intune runs a line-of-business MSI (`/i <file> /q`, `/x <ProductCode> /q`),
 * and fails unless it exits with 0. There is no log: the message has the exit code only.
 */
async function intuneMsiexec(expect: ExpectStatic, args: ReadonlyArray<string>): Promise<void> {
  const result = await runMsiexecAsIs(args, undefined, "system")
  expect(result.code, await describeMsiexecResult(result)).toBe(0)
}

/** Every Uninstall entry of `product`: HKLM in both views, the Uninstall key of SYSTEM and that of the runner user. */
function allUninstallEntries(product: MsiProduct): Array<MsiUninstallEntry> {
  return [...queryMsiUninstallEntries(product.productName, "system"), ...runnerUserUninstallEntries(product)]
}

function runnerUserUninstallEntries(product: MsiProduct): Array<MsiUninstallEntry> {
  return queryMsiUninstallEntries(product.productName).filter(it => it.hive === "HKCU")
}

/**
 * {@link allUninstallEntries} as "<where> <DisplayVersion>", for a snapshot: "HKCU" alone would not say whose key has the entry, so
 * the Uninstall key of SYSTEM is "SYSTEM HKCU" and that of the runner user "runner HKCU".
 */
function describeUninstallEntries(product: MsiProduct): Array<string> {
  return [
    ...queryMsiUninstallEntries(product.productName, "system").map(it => `${it.hive === "HKCU" ? "SYSTEM HKCU" : it.hive} ${it.displayVersion}`),
    ...runnerUserUninstallEntries(product).map(it => `runner HKCU ${it.displayVersion}`),
  ]
}

function uninstallKeyPath(productCode: string): string {
  return `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${productCode}`
}

/**
 * Detection rules for the version `identity` of an app installed per-machine: its MSI product code and version (how Intune detects a
 * line-of-business MSI), and the rules an admin sets for a Win32 app: the version of its executable `exe`, and DisplayVersion of its
 * Uninstall key.
 */
function intuneDetectionRules(identity: MsiIdentity, exe: string): Array<IntuneDetectionRule> {
  return [
    { type: "msiProductCode", productCode: identity.productCode, productVersion: identity.productVersion },
    { type: "fileVersion", path: exe, version: identity.productVersion },
    { type: "registryValue", keyPath: uninstallKeyPath(identity.productCode), valueName: "DisplayVersion", version: identity.productVersion },
  ]
}

async function detect(tmpDir: TmpDir, rules: ReadonlyArray<IntuneDetectionRule>): Promise<Array<boolean>> {
  return evaluateIntuneDetectionRules(rules, await tmpDir.createTempDir({ prefix: "intune-detect" }))
}

/**
 * Runs `run` with no installation of `product` before it (an aborted earlier run can leave one) and none after it, whether it
 * passes or fails: a product left installed turns the install of the next test into an upgrade. `account` uninstalls: a per-user
 * installation can only be removed by the account that has it.
 */
async function withCleanMachine(tmpDir: TmpDir, product: MsiProduct, run: () => Promise<void>, account: MsiexecAccount = "current"): Promise<void> {
  const logDir = await tmpDir.createTempDir({ prefix: "msi-cleanup" })
  await uninstallMsiProducts(product.productName, logDir, account)
  try {
    await run()
  } finally {
    await uninstallMsiProducts(product.productName, logDir, account)
    // an uninstall leaves the files that wait for a restart of Windows, and the next test expects only its own
    await rm((product.perMachine ? perMachineLayout(product) : perUserLayout(product)).installDir, { recursive: true, force: true })
  }
}

const READY_MARKER = "EB_MSI_E2E_READY:"

/**
 * An app that keeps running with a window, as an app that is in use does, and prints its version when the window has loaded: by then
 * the main process, the GPU process and the renderer hold the files of the installation.
 */
const RUNNING_APP_SCRIPT = `
const { app, BrowserWindow } = require("electron")
app.setPath("userData", process.env.EB_MSI_E2E_USER_DATA)
let window
app.whenReady().then(async () => {
  window = new BrowserWindow()
  await window.loadURL("data:text/html,running")
  process.stdout.write("${READY_MARKER}" + app.getVersion() + "\\n")
})
app.on("window-all-closed", () => app.quit())
`

/** Starts the installed app (built with RUNNING_APP_SCRIPT) in the session of the test and waits until it has printed its version. */
async function startApp(tmpDir: TmpDir, exe: string): Promise<{ readonly child: ChildProcess; readonly version: string }> {
  const userData = await tmpDir.createTempDir({ prefix: "msi-user-data" })
  // EBUSY: something, e.g. a virus scanner, still has the executable that was just installed open (see launchAndWaitForQuit)
  const child = await retry(async () => spawn(exe, [], { env: { ...process.env, EB_MSI_E2E_USER_DATA: userData }, stdio: ["ignore", "pipe", "pipe"] }), {
    retries: 30,
    interval: 1000,
    shouldRetry: (error: any) => error?.code === "EBUSY",
  })
  let output = ""
  const version = await new Promise<string>((resolve, reject) => {
    const fail = (reason: string) => reject(new Error(`${exe} ${reason}. Its output:\n${output}`))
    const timer = setTimeout(() => fail("did not load its window within 60 s"), 60 * 1000)
    const onData = (data: Buffer) => {
      output += data.toString()
      const match = output.match(new RegExp(`${READY_MARKER}(\\S+)\\r?\\n`))
      if (match != null) {
        clearTimeout(timer)
        resolve(match[1])
      }
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.once("error", error => {
      clearTimeout(timer)
      fail(`did not start: ${error.message}`)
    })
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      fail(`exited with ${code ?? signal}`)
    })
  })
  return { child, version }
}

/** Ends every process of the installed app, so that no file of it is in use when the next step replaces or removes it. */
async function killApp(product: MsiProduct): Promise<void> {
  const imageName = `${product.productName}.exe`
  try {
    execFileSync("taskkill", ["/F", "/T", "/IM", imageName], { stdio: "ignore" })
  } catch {
    // no such process, or a child that ended with its parent: the wait below tells
  }
  await waitForWindowsProcessExit(imageName)
}

// heavy: Windows Installer runs one installation at a time on a machine, and the tests share the install locations of a product
describe.heavy.ifWindows("msi install", () => {
  // `msiexec /qn` cannot ask for elevation, so without it a per-machine install fails (1603, Error 1925), and only an
  // administrator can register a task that runs as SYSTEM. The GitHub runner is elevated; a normal shell on a developer machine
  // is not, and there only the per-user test runs.
  beforeEach(context => {
    if (["per-machine:", "SYSTEM:", "Intune:"].some(prefix => context.task.name.startsWith(prefix)) && !windowsSession().elevated) {
      context.skip()
    }
  })

  test("per-machine: install and uninstall", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const msi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")

      await msiexec(expect, tmpDir, "install", ["/i", msi.file])
      await expectInstalled(expect, layout, msi)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")

      await msiexec(expect, tmpDir, "uninstall", ["/x", msi.file])
      expectRemoved(expect, PER_MACHINE, layout)
    })
  )

  // The downgrade starts where the upgrade ends (1.0.1 installed), so one test covers both with one build of each version.
  test("per-machine: upgrade replaces the installed version, downgrade is refused", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const oldMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")
      const newMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1")
      expect(newMsi.files.get(ASAR)).not.toBe(oldMsi.files.get(ASAR))

      await msiexec(expect, tmpDir, "install-old", ["/i", oldMsi.file])
      await expectInstalled(expect, layout, oldMsi)
      const oldProductCode = expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")

      // a major upgrade (same UpgradeCode, new ProductCode): the old product is removed, so one registration is left
      const upgrade = await msiexec(expect, tmpDir, "upgrade", ["/i", newMsi.file])
      await expectInstalled(expect, layout, newMsi, upgrade)
      const newProductCode = expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.1")
      expect(newProductCode).not.toBe(oldProductCode)

      // MajorUpgrade/@DowngradeErrorMessage: a launch condition on WIX_DOWNGRADE_DETECTED, which fails the installation (1603).
      // Any other code (1618, 1619, 1639...) means that msiexec never got to evaluate the downgrade.
      const downgrade = await runMsiexec(["/i", oldMsi.file], await tmpDir.getTempFile({ prefix: "downgrade", suffix: ".log" }))
      const downgradeDetails = await describeMsiexecResult(downgrade)
      expect(downgrade.code, downgradeDetails).toBe(1603)
      // the whole log, not its tail: FindRelatedProducts sets the property, and the launch condition logs the message
      expect(decodeMsiLog(await readFile(downgrade.logFile)), downgradeDetails).toMatch(
        /Adding WIX_DOWNGRADE_DETECTED property|A newer version of "EB MSI E2E Machine" is already installed\./
      )
      await expectInstalled(expect, layout, newMsi)
      expect(expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.1")).toBe(newProductCode)
    })
  )

  // Windows Installer decides which files to install while the old version is still there, and only then removes it. By default it does
  // not install a file that is there with a higher version, so such a file can go with the old product although msiexec succeeds. An
  // update of Electron can lower the version of a file: dxil.dll went from 101.7.2308.24 (Electron 41) to 1.8.2502.11 (Electron 42).
  // The other two DLLs are the common cases, which have to work in the same installation: a higher version, and a changed file that
  // keeps its version.
  test("per-machine: upgrade installs every file, also one whose file version goes down", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const oldMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0", {
        versionedDlls: { "version-down.dll": "101.7.2308.24", "version-same.dll": "2.0.0.0", "version-up.dll": "1.8.2502.11" },
      })
      const newMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1", {
        versionedDlls: { "version-down.dll": "1.8.2502.11", "version-same.dll": "2.0.0.0", "version-up.dll": "101.7.2308.24" },
      })
      for (const name of ["version-down.dll", "version-same.dll", "version-up.dll"]) {
        expect(newMsi.files.get(name), `${name} differs between the builds`).not.toBe(oldMsi.files.get(name))
      }

      const install = await msiexec(expect, tmpDir, "install-old", ["/i", oldMsi.file])
      await expectInstalled(expect, layout, oldMsi, install)

      const upgrade = await msiexec(expect, tmpDir, "upgrade", ["/i", newMsi.file])
      await expectInstalled(expect, layout, newMsi, upgrade)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.1")
    })
  )

  // The directory of the app is the public property APPLICATIONFOLDER (the Directory/@Id of template.xml); INSTALLDIR, which msi.md
  // documents, sets it too and wins over it. The second installation reuses the build, so it needs no snapshot entry.
  test("per-machine: APPLICATIONFOLDER and INSTALLDIR set the install directory, INSTALLDIR wins", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const customDir = path.join(await tmpDir.getTempDir({ prefix: "msi-custom-dir" }), "CustomApp")
      const installDir = path.join(await tmpDir.getTempDir({ prefix: "msi-installdir" }), "InstallDirApp")
      // child_process quotes an argument with a space as a whole, and msiexec does not read "PROPERTY=a b" as a property
      expect(`${customDir}${installDir}`).not.toMatch(/\s/)
      const defaultDir = perMachineLayout(PER_MACHINE).installDir
      const msi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")

      await msiexec(expect, tmpDir, "install", ["/i", msi.file, `APPLICATIONFOLDER=${customDir}`])
      await expectInstalled(expect, perMachineLayout(PER_MACHINE, customDir), msi)
      expect(existsSync(defaultDir)).toBe(false)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")

      await msiexec(expect, tmpDir, "uninstall", ["/x", msi.file])
      expectRemoved(expect, PER_MACHINE, perMachineLayout(PER_MACHINE, customDir))

      await msiexec(expect, tmpDir, "install-installdir", ["/i", msi.file, `APPLICATIONFOLDER=${customDir}`, `INSTALLDIR=${installDir}`])
      await expectInstalled(expect, perMachineLayout(PER_MACHINE, installDir), msi)
      expect(existsSync(customDir), `nothing is installed in ${customDir}`).toBe(false)
      expect(existsSync(defaultDir), `nothing is installed in ${defaultDir}`).toBe(false)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")

      await msiexec(expect, tmpDir, "uninstall-installdir", ["/x", msi.file])
      expectRemoved(expect, PER_MACHINE, perMachineLayout(PER_MACHINE, installDir))
    })
  )

  // The install directory is written to the registry, so an upgrade that names no directory stays where the product is; one that names
  // a directory moves it there.
  test("per-machine: an upgrade keeps a custom install directory, unless it names another", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const firstDir = path.join(await tmpDir.getTempDir({ prefix: "msi-remembered-dir" }), "CustomApp")
      const secondDir = path.join(await tmpDir.getTempDir({ prefix: "msi-moved-dir" }), "MovedApp")
      expect(`${firstDir}${secondDir}`).not.toMatch(/\s/)
      const defaultDir = perMachineLayout(PER_MACHINE).installDir
      const v1 = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")
      const v2 = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1")
      const v3 = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.2")

      await msiexec(expect, tmpDir, "install", ["/i", v1.file, `INSTALLDIR=${firstDir}`])
      await expectInstalled(expect, perMachineLayout(PER_MACHINE, firstDir), v1)

      await msiexec(expect, tmpDir, "upgrade-remembered", ["/i", v2.file])
      await expectInstalled(expect, perMachineLayout(PER_MACHINE, firstDir), v2)
      expect(existsSync(defaultDir), `nothing is installed in ${defaultDir}`).toBe(false)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.1")

      await msiexec(expect, tmpDir, "upgrade-moved", ["/i", v3.file, `INSTALLDIR=${secondDir}`])
      await expectInstalled(expect, perMachineLayout(PER_MACHINE, secondDir), v3)
      expect(existsSync(firstDir), `${firstDir} is removed`).toBe(false)
      expect(existsSync(defaultDir), `nothing is installed in ${defaultDir}`).toBe(false)

      await msiexec(expect, tmpDir, "uninstall", ["/x", v3.file])
      expectRemoved(expect, PER_MACHINE, perMachineLayout(PER_MACHINE, secondDir))
    })
  )

  // The scope at install time differs from the built one: a perMachine: false build (ALLUSERS=2) installed with ALLUSERS=1 on the
  // command line, which msi.md recommends, writes the directory to HKLM through HKMU. The upgrade has to find it there, and the
  // build does not know which hive was written. The shortcuts of all users (perMachineLayout) show that ALLUSERS=1 overrides
  // MSIINSTALLPERUSER=1; the hive of the Uninstall entry does not tell the scopes apart (see the per-user test).
  // Then a per-user installation of the next version, which does not detect the per-machine product (FindRelatedProducts only looks
  // in the scope of the installation), is not an upgrade: it goes to the per-user directory, not into the remembered one.
  test("per-machine: a per-user build installed with ALLUSERS=1 keeps a custom install directory on upgrade", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_USER, async () => {
      const dir = path.join(await tmpDir.getTempDir({ prefix: "msi-scope-dir" }), "CustomApp")
      expect(dir).not.toMatch(/\s/)
      const defaultDir = perMachineLayout(PER_USER).installDir
      const v1 = await buildMsi(expect, tmpDir, PER_USER, "1.0.0")
      const v2 = await buildMsi(expect, tmpDir, PER_USER, "1.0.1")
      const v3 = await buildMsi(expect, tmpDir, PER_USER, "1.0.2")

      await msiexec(expect, tmpDir, "install", ["/i", v1.file, "ALLUSERS=1", `INSTALLDIR=${dir}`])
      await expectInstalled(expect, perMachineLayout(PER_USER, dir), v1)

      await msiexec(expect, tmpDir, "upgrade-remembered", ["/i", v2.file, "ALLUSERS=1"])
      await expectInstalled(expect, perMachineLayout(PER_USER, dir), v2)
      expect(existsSync(defaultDir), `nothing is installed in ${defaultDir}`).toBe(false)
      expect(existsSync(perUserLayout(PER_USER).installDir), "nothing is installed in the per-user directory").toBe(false)
      expectRegistered(expect, PER_USER, null, "1.0.1")

      await msiexec(expect, tmpDir, "install-per-user", ["/i", v3.file])
      await expectInstalled(expect, perUserLayout(PER_USER), v3)
      // the per-machine product is untouched
      await expectInstalled(expect, perMachineLayout(PER_USER, dir), v2)
      expect(
        queryMsiUninstallEntries(PER_USER.productName)
          .map(it => it.displayVersion)
          .sort()
      ).toEqual(["1.0.1.0", "1.0.2.0"])

      await msiexec(expect, tmpDir, "uninstall-per-user", ["/x", v3.file])
      expect(existsSync(perUserLayout(PER_USER).installDir), "the per-user directory is removed").toBe(false)
      await msiexec(expect, tmpDir, "uninstall", ["/x", v2.file])
      expectRemoved(expect, PER_USER, perMachineLayout(PER_USER, dir))
    })
  )

  // template.xml copies INSTALLDIR to APPLICATIONFOLDER with a SetProperty conditioned on `INSTALLDIR AND NOT Installed`, so an
  // INSTALLDIR given to a repair of the installed product does not move the app. `msiexec /fa` drops the properties of its command
  // line (its log shows only REINSTALL and REINSTALLMODE), so it never reaches the condition; it is checked here for the files only.
  // `/i` with REINSTALL=ALL REINSTALLMODE=a is the same repair and keeps INSTALLDIR, so it runs the condition: the action is skipped
  // and APPLICATIONFOLDER keeps the directory of the install. The log, not the files, is what shows the condition: a reinstall writes
  // the components where they are installed, so the checks of the files alone could pass without it.
  test("per-machine: INSTALLDIR sets the install directory, a repair does not move it", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const root = await tmpDir.getTempDir({ prefix: "msi-installdir" })
      const installDir = path.join(root, "InstallDirApp")
      const repairDir = path.join(root, "RepairDirApp")
      // child_process quotes an argument with a space as a whole, and msiexec does not read "PROPERTY=a b" as a property
      expect(root).not.toMatch(/\s/)
      const layout = perMachineLayout(PER_MACHINE, installDir)
      const msi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")

      await msiexec(expect, tmpDir, "install", ["/i", msi.file, `INSTALLDIR=${installDir}`])
      await expectInstalled(expect, layout, msi)
      expect(existsSync(perMachineLayout(PER_MACHINE).installDir)).toBe(false)
      const productCode = expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")

      await rm(layout.asar)
      await msiexec(expect, tmpDir, "repair-fa", ["/fa", msi.file, `INSTALLDIR=${repairDir}`])
      await expectInstalled(expect, layout, msi)
      expect(existsSync(repairDir), `nothing is installed in ${repairDir}`).toBe(false)

      await rm(layout.asar)
      const repair = await runMsiexec(
        ["/i", msi.file, "REINSTALL=ALL", "REINSTALLMODE=a", `INSTALLDIR=${repairDir}`],
        await tmpDir.getTempFile({ prefix: "repair", suffix: ".log" })
      )
      const repairDetails = await describeMsiexecResult(repair)
      expect(repair.code, repairDetails).toBe(0)
      // SetProperty names its custom action `Set` + the property
      const repairLog = decodeMsiLog(await readFile(repair.logFile))
      expect(repairLog, repairDetails).toContain("PROPERTY CHANGE: Adding INSTALLDIR property.")
      expect(repairLog, repairDetails).toContain("Skipping action: SetAPPLICATIONFOLDER (condition is false)")
      expect(repairLog, repairDetails).not.toContain("Doing action: SetAPPLICATIONFOLDER")
      expect(repairLog, repairDetails).not.toMatch(/PROPERTY CHANGE: \w+ APPLICATIONFOLDER property\.[^\r\n]*RepairDirApp/)
      await expectInstalled(expect, layout, msi)
      expect(existsSync(repairDir), `nothing is installed in ${repairDir}`).toBe(false)
      expect(existsSync(perMachineLayout(PER_MACHINE).installDir)).toBe(false)
      expect(expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")).toBe(productCode)

      await msiexec(expect, tmpDir, "uninstall", ["/x", msi.file])
      expectRemoved(expect, PER_MACHINE, layout)
      expect(existsSync(repairDir)).toBe(false)
    })
  )

  // The default scope. In the elevated session of the runner it still installs per-user: MSIINSTALLPERUSER=1 with ALLUSERS=2
  // selects the per-user context whatever the privileges of the user are.
  test("per-user: installs outside Program Files and uninstalls", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_USER, async () => {
      const layout = perUserLayout(PER_USER)
      const msi = await buildMsi(expect, tmpDir, PER_USER, "1.0.0")

      await msiexec(expect, tmpDir, "install", ["/i", msi.file])
      await expectInstalled(expect, layout, msi)
      // The hive is not asserted. On the GitHub runner the entry is in HKLM although the install is per-user (ALLUSERS ends up
      // empty, the files and the shortcuts are in the profile of the user): what tells the scopes apart is where the files are.
      expectRegistered(expect, PER_USER, null, "1.0.0")
      for (const dirName of [PER_USER.name, PER_USER.productName]) {
        expect(existsSync(path.join(programFiles(), dirName)), `nothing is installed in ${path.join(programFiles(), dirName)}`).toBe(false)
      }
      expect(existsSync(perMachineLayout(PER_USER).startMenuShortcut)).toBe(false)
      expect(existsSync(perMachineLayout(PER_USER).desktopShortcut)).toBe(false)

      await msiexec(expect, tmpDir, "uninstall", ["/x", msi.file])
      expectRemoved(expect, PER_USER, layout)
    })
  )

  // Device management tools and Group Policy startup scripts run msiexec as SYSTEM, not as an elevated
  // user. A per-machine MSI does not depend on the account: Program Files, the Start Menu and the Desktop of all users.
  test("SYSTEM: per-machine installs into Program Files, not into the SYSTEM profile", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const msi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")

      await msiexec(expect, tmpDir, "install-system", ["/i", msi.file], "system")
      await expectInstalled(expect, layout, msi)
      expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.0")
      // the directory is there, so the checks below do look into it
      expect(existsSync(path.join(systemProfile(), "AppData", "Local")), `${systemProfile()} is readable`).toBe(true)
      for (const dirName of [PER_MACHINE.name, PER_MACHINE.productName]) {
        expect(existsSync(path.join(systemProfilePrograms(), dirName)), `nothing is installed in ${path.join(systemProfilePrograms(), dirName)}`).toBe(false)
      }

      await msiexec(expect, tmpDir, "uninstall-system", ["/x", msi.file], "system")
      expectRemoved(expect, PER_MACHINE, layout)
    })
  )

  // How a managed device gets an update: SYSTEM upgrades (session 0) while the app runs in the session of a user, whom nobody asks to
  // close it. The app usually keeps running, because the Restart Manager of a SYSTEM installation does not reach the session of the user:
  // msiexec exits with 3010 and a file in use (app.asar) is replaced at the next restart. Whether the app survives is not asserted, but
  // reported: either way the app must start, and every file must be there, now or after the restart that 3010 asks for. /qn is /q.
  // The app runs in the session of the test process. If that is session 0 too, the test still checks an upgrade over a running app, but
  // not one across sessions; the report says which of the two it was.
  test("SYSTEM: upgrade while the app is running in a user session installs every file", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const oldMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0", { mainScript: RUNNING_APP_SCRIPT })
      const newMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1", { mainScript: RUNNING_APP_SCRIPT })

      await msiexec(expect, tmpDir, "install-system", ["/i", oldMsi.file], "system")
      await expectInstalled(expect, layout, oldMsi)
      try {
        const running = await startApp(tmpDir, layout.exe)
        expect(running.version).toBe("1.0.0")

        const { sessionId } = windowsSession()
        const renamesBefore = queryPendingFileRenames()
        const upgrade = await runMsiexec(["/i", newMsi.file], await tmpDir.getTempFile({ prefix: "upgrade-system", suffix: ".log" }), undefined, "system")
        // runMsiexec blocks the event loop when it runs as SYSTEM: let the exit of the app arrive
        await new Promise(resolve => setTimeout(resolve, 1000))
        const survived = running.child.exitCode == null && running.child.signalCode == null
        const installed = await listFiles(layout.installDir)
        const diff = diffFileLists(newMsi.files, installed)
        const pendingRenames = addedFileRenames(renamesBefore, queryPendingFileRenames())
        const report = [
          `the app runs in session ${sessionId}, msiexec in session 0${sessionId === 0 ? ": THE SAME SESSION, SO AN UPGRADE ACROSS SESSIONS WAS NOT TESTED" : ""}`,
          `msiexec exited with ${upgrade.code}; the running app ${survived ? "survived the upgrade" : `ended (${running.child.exitCode ?? running.child.signalCode})`}`,
          `files in ${layout.installDir}: ${installed.size} installed, ${newMsi.files.size} in the build`,
          await describeFileListDiff(diff, newMsi.files, installed, null),
          "added by this upgrade to what Windows does at its next restart:",
          ...pendingRenames.map(it => `  ${it.from} -> ${it.to ?? "(deleted)"}`),
          "the log of msiexec about files it did not install or found in use:",
          await readMsiLogFileLines(
            upgrade.logFile,
            [...diff.missing, ...diff.changed].map(it => path.posix.basename(it))
          ),
        ].join("\n")
        console.log(report)

        expect([0, 3010], `${report}\n${await describeMsiexecResult(upgrade)}`).toContain(upgrade.code)
        // a file of the old version that is in use may stay until the restart, but only if the file of the build then takes its place
        const outdated = diff.changed.filter(it => {
          const replacement = upgrade.code === 3010 ? replacementAtRestart(path.join(layout.installDir, it), pendingRenames) : null
          return replacement == null || installed.get(path.relative(layout.installDir, replacement).split(path.sep).join("/")) !== newMsi.files.get(it)
        })
        expect({ missing: diff.missing, outdated }, report).toEqual({ missing: [], outdated: [] })
        const newFiles = [...newMsi.files.keys()].map(it => path.join(layout.installDir, it))
        expect(filesLostAtRestart(newFiles, pendingRenames), report).toEqual([])
        expectRegistered(expect, PER_MACHINE, "HKLM", "1.0.1")

        await killApp(PER_MACHINE)
        // the version comes from app.asar
        expect((await startApp(tmpDir, layout.exe)).version).toBe(diff.changed.includes(ASAR) ? "1.0.0" : "1.0.1")
      } finally {
        // the uninstall that follows must not find the app running; a failure here must not replace the error of the test
        await killApp(PER_MACHINE).catch((error: any) => console.warn(error.message))
      }
    })
  )

  // The trap of the default scope that website/docs/msi.md warns about (perMachine section): ALLUSERS=2 with MSIINSTALLPERUSER=1
  // installs per-user for SYSTEM too, so the app lands in the profile of SYSTEM, where no signed-in user finds it.
  test("SYSTEM: per-user (the default) installs into the SYSTEM profile", options, ({ expect, tmpDir }) =>
    withCleanMachine(
      tmpDir,
      PER_USER,
      async () => {
        const installDir = path.join(systemProfilePrograms(), PER_USER.name)
        const msi = await buildMsi(expect, tmpDir, PER_USER, "1.0.0")

        await msiexec(expect, tmpDir, "install-system", ["/i", msi.file], "system")
        await expectFilesInstalled(expect, installDir, msi)
        for (const dir of [path.join(programFiles(), PER_USER.name), path.join(programFiles(), PER_USER.productName), perUserLayout(PER_USER).installDir]) {
          expect(existsSync(dir), `nothing is installed in ${dir}`).toBe(false)
        }
        // registered once where the cleanup as SYSTEM looks (HKLM or the Uninstall key of SYSTEM), so a failed run is cleaned up
        const entries = queryMsiUninstallEntries(PER_USER.productName, "system")
        expect(entries).toEqual([
          { hive: expect.stringMatching(/^HK(LM|CU)$/), productCode: expect.stringMatching(PRODUCT_CODE), displayName: PER_USER.productName, displayVersion: "1.0.0.0" },
        ])
        console.log(`a per-user install of SYSTEM is registered in ${entries[0]?.hive}`)

        await msiexec(expect, tmpDir, "uninstall-system", ["/x", msi.file], "system")
        expect(existsSync(installDir), `${installDir} is removed`).toBe(false)
        expect(queryMsiUninstallEntries(PER_USER.productName, "system")).toEqual([])
      },
      "system"
    )
  )
  // Intune runs a line-of-business MSI as SYSTEM with one argument added, /q: no /norestart, no log, no property. Whether the app
  // is installed is then decided as SYSTEM too: by the product code for a line-of-business MSI, by the file or registry rules an
  // admin sets for a Win32 app.
  test("Intune: per-machine installs and upgrades with /q as SYSTEM, and the detection rules follow", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const layout = perMachineLayout(PER_MACHINE)
      const oldMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")
      const newMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1")
      const oldIdentity = readMsiIdentity(oldMsi.file)
      const newIdentity = readMsiIdentity(newMsi.file)
      // what makes 1.0.1 a major upgrade of 1.0.0: the versions share the UpgradeCode, and each has a ProductCode of its own
      expect(newIdentity.upgradeCode).toBe(oldIdentity.upgradeCode)
      expect(newIdentity.productCode).not.toBe(oldIdentity.productCode)
      expect([oldIdentity.productVersion, newIdentity.productVersion]).toEqual(["1.0.0.0", "1.0.1.0"])
      // the rules of both versions in one SYSTEM run: [1.0.0 product code, file version, registry, then the same for 1.0.1]
      const rules = [...intuneDetectionRules(oldIdentity, layout.exe), ...intuneDetectionRules(newIdentity, layout.exe)]
      expect(await detect(tmpDir, rules), "nothing is detected before the install").toEqual([false, false, false, false, false, false])

      await intuneMsiexec(expect, ["/i", oldMsi.file, "/q"])
      await expectInstalled(expect, layout, oldMsi)
      expect(allUninstallEntries(PER_MACHINE)).toEqual([{ hive: "HKLM", productCode: oldIdentity.productCode, displayName: PER_MACHINE.productName, displayVersion: "1.0.0.0" }])
      expect(await detect(tmpDir, rules), "1.0.0 is detected, 1.0.1 is not").toEqual([true, true, true, false, false, false])

      await intuneMsiexec(expect, ["/i", newMsi.file, "/q"])
      await expectInstalled(expect, layout, newMsi)
      // one entry: the upgrade removed 1.0.0, so Apps & features (and an inventory that reads it) lists the app once
      expect(allUninstallEntries(PER_MACHINE)).toEqual([{ hive: "HKLM", productCode: newIdentity.productCode, displayName: PER_MACHINE.productName, displayVersion: "1.0.1.0" }])
      expect(await detect(tmpDir, rules), "1.0.1 is detected, 1.0.0 is not").toEqual([false, false, false, true, true, true])

      // Intune uninstalls a line-of-business MSI by its product code
      await intuneMsiexec(expect, ["/x", newIdentity.productCode, "/q"])
      expectRemoved(expect, PER_MACHINE, layout)
      expect(allUninstallEntries(PER_MACHINE)).toEqual([])
      expect(await detect(tmpDir, rules), "nothing is detected after the uninstall").toEqual([false, false, false, false, false, false])
    })
  )

  // The known-bad case of the UpgradeCode and single-entry checks above: a version built with another UpgradeCode (msi.upgradeCode
  // set in one build only) is another product. Windows Installer installs it next to the old one, which stays registered.
  test("Intune: a version with another UpgradeCode installs next to the old one", options, ({ expect, tmpDir }) =>
    withCleanMachine(tmpDir, PER_MACHINE, async () => {
      const otherUpgradeCode = "6F2D3C1B-0E4A-4B5C-8D7E-9FA0B1C2D3E4"
      const oldMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.0")
      const newMsi = await buildMsi(expect, tmpDir, PER_MACHINE, "1.0.1", { upgradeCode: otherUpgradeCode })
      const oldIdentity = readMsiIdentity(oldMsi.file)
      const newIdentity = readMsiIdentity(newMsi.file)
      expect(newIdentity.upgradeCode).toBe(`{${otherUpgradeCode}}`)
      expect(newIdentity.upgradeCode).not.toBe(oldIdentity.upgradeCode)

      await intuneMsiexec(expect, ["/i", oldMsi.file, "/q"])
      await intuneMsiexec(expect, ["/i", newMsi.file, "/q"])
      const entries = allUninstallEntries(PER_MACHINE)
      expect(entries.map(it => it.productCode).sort()).toEqual([oldIdentity.productCode, newIdentity.productCode].sort())
      expect(entries.map(it => it.displayVersion).sort()).toEqual(["1.0.0.0", "1.0.1.0"])
      // both versions pass their detection rules at once (the file rule of 1.0.0 aside: 1.0.1 overwrote the executable)
      const layout = perMachineLayout(PER_MACHINE)
      const rules = [...intuneDetectionRules(oldIdentity, layout.exe), ...intuneDetectionRules(newIdentity, layout.exe)]
      expect(await detect(tmpDir, rules)).toEqual([true, false, true, true, true, true])
    })
  )

  // Records what the default scope (perMachine: false) does when Intune installs it as SYSTEM with /q. It is not a check of what
  // should happen: website/docs/msi.md warns about it, and changing the default is out of scope here (#10758). The app lands in the
  // profile of SYSTEM, where no signed-in user finds it, while the rules that look at the MSI and at HKLM report it as installed.
  test("Intune: per-user (the default) with /q as SYSTEM, as it is", options, ({ expect, tmpDir }) =>
    withCleanMachine(
      tmpDir,
      PER_USER,
      async () => {
        const msi = await buildMsi(expect, tmpDir, PER_USER, "1.0.0")
        const identity = readMsiIdentity(msi.file)
        const exeName = `${PER_USER.productName}.exe`
        const locations: Record<string, string> = {
          "Program Files": path.join(programFiles(), PER_USER.productName),
          "Program Files (package name)": path.join(programFiles(), PER_USER.name),
          "SYSTEM profile": path.join(systemProfilePrograms(), PER_USER.name),
          "runner user profile": perUserLayout(PER_USER).installDir,
        }

        const install = await runMsiexecAsIs(["/i", msi.file, "/q"], undefined, "system")
        const [productCode, fileInProgramFiles, registry, fileInSystemProfile] = await detect(tmpDir, [
          ...intuneDetectionRules(identity, path.join(locations["Program Files"], exeName)),
          { type: "fileVersion", path: path.join(locations["SYSTEM profile"], exeName), version: identity.productVersion },
        ])
        expect({
          msiScope: { ALLUSERS: identity.allUsers, MSIINSTALLPERUSER: identity.msiInstallPerUser },
          exitCode: install.code,
          installedIn: Object.keys(locations).filter(name => existsSync(path.join(locations[name], exeName))),
          uninstallEntries: describeUninstallEntries(PER_USER),
          detectedAsSystem: { productCode, fileInProgramFiles, registry, fileInSystemProfile },
        }).toMatchInlineSnapshot(`
          {
            "detectedAsSystem": {
              "fileInProgramFiles": false,
              "fileInSystemProfile": true,
              "productCode": true,
              "registry": true,
            },
            "exitCode": 0,
            "installedIn": [
              "SYSTEM profile",
            ],
            "msiScope": {
              "ALLUSERS": "2",
              "MSIINSTALLPERUSER": "1",
            },
            "uninstallEntries": [
              "HKLM 1.0.0.0",
            ],
          }
        `)

        await intuneMsiexec(expect, ["/x", identity.productCode, "/q"])
        expect(allUninstallEntries(PER_USER)).toEqual([])
      },
      "system"
    )
  )
})
