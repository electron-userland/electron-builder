// Installs a one-click NSIS installer the way a device management tool (Intune, for example) deploys a Win32 app: as SYSTEM, in
// session 0 with no user signed in, with `/S` and nothing else, then uninstalls it with the command of its UninstallString plus
// `/S`. Checks where the app goes, how it is registered, and what detection rules on its file version and its registry entry see.
//
// Current behavior that such a deployment trips over is recorded in the snapshot, not changed: what the installer leaves in the
// profile of SYSTEM, the 32-bit registry view, and the default per-user installer run as SYSTEM. Refs #10758.
//
// SYSTEM runs the installer through a one-shot scheduled task (runAsSystem): psexec is not on the GitHub runner.

import { CURRENT_APP_INSTALLER_FILE_NAME, hashFile, UUID } from "builder-util-runtime"
import { ELECTRON_BUILDER_NS_UUID } from "app-builder-lib/src/targets/win/nsis/progId"
import { Arch, Platform } from "electron-builder"
import { existsSync, readdirSync } from "fs"
import { move } from "fs-extra"
import { readdir } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { beforeEach, ExpectStatic } from "vitest"
import { MsiUninstallEntry, queryMsiUninstallEntries, queryWindowsSession, runAsSystem, windowsProgramFiles } from "../helpers/msiexec"
import { app, EXTENDED_TIMEOUT } from "../helpers/packTester"
import { detectInstalled, DetectionResult, queryDetectionState } from "../helpers/windowsDetection"
import { removeWindowsPath } from "../updater/blackboxInstallWindows"

const options = { retry: 1, timeout: EXTENDED_TIMEOUT } as const
const VERSION = "1.0.0"
const INSTALLER_TIMEOUT_MS = 5 * 60 * 1000

interface NsisProduct {
  readonly perMachine: boolean
  /** ProductName: the name of the executable, of the uninstaller and, per machine, of the install directory. Letters and spaces only, so the installer uses it. */
  readonly productName: string
  /** package.json `name`: the per-user install directory and the updater cache directory are named after it */
  readonly name: string
  /** `nsis.guid` is derived from it: the name of the Uninstall registry key */
  readonly appId: string
  /** a publish configuration writes app-update.yml, and then the installer keeps a copy of itself for electron-updater */
  readonly publish: boolean
}

// names of their own: the other NSIS tests install "TestApp" and the MSI tests "EB MSI E2E ..."
const PER_MACHINE: NsisProduct = {
  perMachine: true,
  productName: "EB NSIS E2E Machine",
  name: "eb-nsis-e2e-machine",
  appId: "build.electron.test.nsis.system.perMachine",
  publish: false,
}
const PER_MACHINE_UPDATABLE: NsisProduct = {
  perMachine: true,
  productName: "EB NSIS E2E Updatable",
  name: "eb-nsis-e2e-updatable",
  appId: "build.electron.test.nsis.system.updatable",
  publish: true,
}
const PER_USER: NsisProduct = { perMachine: false, productName: "EB NSIS E2E User", name: "eb-nsis-e2e-user", appId: "build.electron.test.nsis.system.perUser", publish: false }

const UNINSTALL_KEY_ROOT = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"

function uninstallKeyName(product: NsisProduct): string {
  return UUID.v5(product.appId, ELECTRON_BUILDER_NS_UUID)
}

/** `uninstallDisplayName` defaults to "${productName} ${version}" */
function displayName(product: NsisProduct): string {
  return `${product.productName} ${VERSION}`
}

function windowsDir(): string {
  return process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows"
}

/**
 * The profile of LocalSystem, as a 64-bit process (System32) and as a 32-bit one such as the NSIS installer (SysWOW64, where WOW64
 * redirects System32) reaches it. The installer writes into the second when it writes to the %LOCALAPPDATA% of SYSTEM.
 */
const SYSTEM_PROFILES = [
  { label: "System32", dir: () => path.join(windowsDir(), "System32", "config", "systemprofile") },
  { label: "SysWOW64", dir: () => path.join(windowsDir(), "SysWOW64", "config", "systemprofile") },
] as const

/** Where a per-machine installer puts the app: below Program Files, in a directory named after the product. */
function perMachineInstallDir(product: NsisProduct): string {
  return path.join(windowsProgramFiles(), product.productName)
}

/** Where a per-user installer that SYSTEM runs puts the app: %LOCALAPPDATA%\Programs of the profile of SYSTEM, named after package.json `name`. */
function perUserInstallDir(product: NsisProduct, systemProfile: string): string {
  return path.join(systemProfile, "AppData", "Local", "Programs", product.name)
}

function appExe(dir: string, product: NsisProduct): string {
  return path.join(dir, `${product.productName}.exe`)
}

function uninstallerExe(dir: string, product: NsisProduct): string {
  return path.join(dir, `Uninstall ${product.productName}.exe`)
}

/**
 * What of `product` is in the profile of SYSTEM, relative to the profile: its per-user install directory and the updater cache
 * directory with the copy of the installer (AppInfo.updaterCacheDirName).
 */
function systemProfileLeftovers(product: NsisProduct): Array<string> {
  const candidates = [path.join("AppData", "Local", "Programs", product.name), path.join("AppData", "Local", `${product.name}-updater`, CURRENT_APP_INSTALLER_FILE_NAME)]
  const found: Array<string> = []
  for (const profile of SYSTEM_PROFILES) {
    for (const candidate of candidates) {
      if (existsSync(path.join(profile.dir(), candidate))) {
        found.push(`<${profile.label} systemprofile>\\${candidate}`)
      }
    }
  }
  return found
}

/**
 * The folders of a profile where an app or its installer leaves something of its own: data and caches (AppData\Local, AppData\Roaming),
 * and shortcuts (Desktop, Start Menu\Programs).
 */
const PROFILE_ROOTS = [path.join("AppData", "Local"), path.join("AppData", "Roaming"), "Desktop", path.join("AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs")]

/** Fails unless the test can list both views of the profile of SYSTEM: a check of what is in it must not pass by not looking. */
function expectSystemProfilesReadable(expect: ExpectStatic): void {
  for (const profile of SYSTEM_PROFILES) {
    expect(() => readdirSync(profile.dir()), `the ${profile.label} view of the profile of SYSTEM is readable`).not.toThrow()
  }
}

/**
 * The entries of {@link PROFILE_ROOTS} in both views of the profile of SYSTEM, as `<view systemprofile>\<root>\<name>`. A root that
 * is not there has none; any other error (access denied) throws, so that nothing is missed silently.
 */
function listSystemProfile(): Set<string> {
  const entries = new Set<string>()
  for (const profile of SYSTEM_PROFILES) {
    for (const root of PROFILE_ROOTS) {
      let names: Array<string>
      try {
        names = readdirSync(path.join(profile.dir(), root))
      } catch (error: any) {
        if (error.code === "ENOENT") {
          continue
        }
        throw error
      }
      for (const name of names) {
        entries.add(`<${profile.label} systemprofile>\\${root}\\${name}`)
      }
    }
  }
  return entries
}

/** What {@link listSystemProfile} finds now that was not in `before`, whatever its name. */
function newInSystemProfile(before: ReadonlySet<string>): Array<string> {
  return [...listSystemProfile()].filter(it => !before.has(it)).sort()
}

interface BuiltInstaller {
  readonly file: string
  readonly exeHash: string
}

async function buildInstaller(expect: ExpectStatic, tmpDir: TmpDir, product: NsisProduct): Promise<BuiltInstaller> {
  let built: BuiltInstaller | null = null
  await app(
    expect,
    {
      targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
      config: {
        appId: product.appId,
        productName: product.productName,
        extraMetadata: { name: product.name, version: VERSION },
        // the fourth field of the file version: otherwise taken from the BUILD_NUMBER-like variables of a CI system
        buildNumber: "0",
        nsis: { perMachine: product.perMachine },
        publish: product.publish ? { provider: "generic", url: "https://example.com/updates" } : null,
      },
    },
    {
      packed: async context => {
        const installerName = (await readdir(context.outDir)).find(it => it.endsWith(` Setup ${VERSION}.exe`))
        if (installerName == null) {
          throw new Error(`no installer in ${context.outDir}`)
        }
        // the project dir is removed when the build is done
        const file = path.join(await tmpDir.getTempDir({ prefix: "nsis-system" }), installerName)
        await move(path.join(context.outDir, installerName), file)
        built = { file, exeHash: await hashFile(appExe(context.getContent(Platform.WINDOWS, Arch.x64), product)) }
      },
    }
  )
  if (built == null) {
    throw new Error(`the build of ${product.productName} made no installer`)
  }
  return built
}

/** Runs `file args` as SYSTEM and fails unless it exits with 0. */
function runAsSystemOk(expect: ExpectStatic, file: string, args: ReadonlyArray<string>): void {
  expect(runAsSystem(file, args, INSTALLER_TIMEOUT_MS), `${file} ${args.join(" ")} as SYSTEM`).toBe(0)
}

/**
 * The uninstaller exits first and goes on from a copy of itself: it removes the install directory, then the shortcuts, then the
 * Uninstall entry (uninstaller.nsh). So what it removes is checked only once `isDone` holds or `timeoutMs` has passed; the
 * assertions that follow then report what is left. Returns whether `isDone` held.
 */
async function waitUntil(isDone: () => boolean, timeoutMs = 2 * 60 * 1000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!isDone()) {
    if (Date.now() > deadline) {
      return false
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return true
}

/** Whether the uninstaller of `product` is done with `dir`: the directory and every Uninstall entry are gone. */
function isUninstalled(product: NsisProduct, dir: string): boolean {
  if (existsSync(dir)) {
    return false
  }
  const entries = uninstallEntries(product)
  return entries.system.length === 0 && entries.currentUser.length === 0
}

/** The Uninstall entries of `product` in HKLM (both views), in the HKCU of SYSTEM and in the HKCU of the test user. */
function uninstallEntries(product: NsisProduct): { system: Array<MsiUninstallEntry>; currentUser: Array<MsiUninstallEntry> } {
  return {
    system: queryMsiUninstallEntries(displayName(product), "system"),
    currentUser: queryMsiUninstallEntries(displayName(product), "current").filter(it => it.hive === "HKCU"),
  }
}

/** Intune-style rules: the file version of the app in Program Files and DisplayVersion of its Uninstall entry in HKLM, at least `minimum`. */
function detect(product: NsisProduct, minimum: string): DetectionResult {
  const state = queryDetectionState({
    file: appExe(perMachineInstallDir(product), product),
    registryKey: `${UNINSTALL_KEY_ROOT}\\${uninstallKeyName(product)}`,
    registryValue: "DisplayVersion",
  })
  return detectInstalled(state, minimum)
}

/**
 * Silently uninstalls every installation of `product` that SYSTEM can have made (per machine, or per user into either view of its
 * profile) and removes the updater cache in its profile, so that neither an aborted earlier run nor a failed test leaves one
 * behind. Reports what it cannot remove instead of throwing: it runs in `finally`, where it must not replace the error of the test.
 */
async function cleanUp(product: NsisProduct): Promise<void> {
  const installs = [
    { dir: perMachineInstallDir(product), scope: "/allusers" },
    ...SYSTEM_PROFILES.map(profile => ({ dir: perUserInstallDir(product, profile.dir()), scope: "/currentuser" })),
  ]
  for (const { dir, scope } of installs) {
    const uninstaller = uninstallerExe(dir, product)
    if (!existsSync(uninstaller)) {
      continue
    }
    try {
      runAsSystem(uninstaller, [scope, "/S"], INSTALLER_TIMEOUT_MS)
      if (!(await waitUntil(() => !existsSync(dir)))) {
        console.warn(`${dir} is still there after its uninstaller ran`)
      }
    } catch (error: any) {
      console.warn(`Cannot uninstall ${dir}: ${error.message}`)
    }
  }
  for (const profile of SYSTEM_PROFILES) {
    const updaterCache = path.join(profile.dir(), "AppData", "Local", `${product.name}-updater`)
    try {
      await removeWindowsPath(updaterCache)
    } catch (error: any) {
      console.warn(`Cannot remove ${updaterCache}: ${error.message}`)
    }
  }
}

async function withCleanMachine(product: NsisProduct, run: () => Promise<void>): Promise<void> {
  await cleanUp(product)
  try {
    await run()
  } finally {
    await cleanUp(product)
  }
}

interface ProfileState {
  readonly afterInstall: Array<string>
  readonly afterUninstall: Array<string>
}

/**
 * Installs the per-machine `product` as SYSTEM with `/S`, checks the installation and the detection rules, uninstalls it as SYSTEM
 * with its UninstallString and `/S`, and checks that the rules no longer detect it. Returns, after the install and after the
 * uninstall, the known locations of {@link systemProfileLeftovers} and everything new in the profile of SYSTEM.
 */
async function installAndUninstallPerMachine(expect: ExpectStatic, tmpDir: TmpDir, product: NsisProduct): Promise<{ leftovers: ProfileState; newInProfile: ProfileState }> {
  const installer = await buildInstaller(expect, tmpDir, product)
  const dir = perMachineInstallDir(product)
  const exe = appExe(dir, product)
  const uninstaller = uninstallerExe(dir, product)

  // the check of what is in the profile of SYSTEM does look into it
  expectSystemProfilesReadable(expect)
  const profileBefore = listSystemProfile()

  runAsSystemOk(expect, installer.file, ["/S"])

  expect(existsSync(exe), `${exe} is installed`).toBe(true)
  expect(await hashFile(exe)).toBe(installer.exeHash)
  // one entry, in the 64-bit view of HKLM; none in the HKCU of SYSTEM or of the test user
  expect(uninstallEntries(product)).toEqual({
    system: [{ hive: "HKLM", productCode: uninstallKeyName(product), displayName: displayName(product), displayVersion: VERSION }],
    currentUser: [],
  })
  const afterInstall = systemProfileLeftovers(product)
  const newAfterInstall = newInSystemProfile(profileBefore)
  expect(
    afterInstall.filter(it => it.includes("\\Programs\\")),
    "nothing is installed into the profile of SYSTEM"
  ).toEqual([])

  expect(detect(product, VERSION)).toEqual({ file: true, registry: true, registry32BitApp: false })
  // a rule for a newer version does not detect this one: the rules compare versions, not only presence
  expect(detect(product, "1.0.1")).toEqual({ file: false, registry: false, registry32BitApp: false })

  // UninstallString is `"<uninstaller>" /allusers`; a deployment tool adds /S
  runAsSystemOk(expect, uninstaller, ["/allusers", "/S"])
  await waitUntil(() => isUninstalled(product, dir))
  expect(existsSync(dir), `${dir} is removed`).toBe(false)
  expect(uninstallEntries(product)).toEqual({ system: [], currentUser: [] })
  expect(detect(product, VERSION)).toEqual({ file: false, registry: false, registry32BitApp: false })

  return {
    leftovers: { afterInstall, afterUninstall: systemProfileLeftovers(product) },
    newInProfile: { afterInstall: newAfterInstall, afterUninstall: newInSystemProfile(profileBefore) },
  }
}

// heavy: the tests install into Program Files and the profile of SYSTEM, which are shared by every process on the machine
describe.heavy.ifWindows("nsis install as SYSTEM", () => {
  // only an administrator can register a task that runs as SYSTEM: the GitHub runner is elevated, a normal shell is not
  beforeEach(context => {
    if (!queryWindowsSession().elevated) {
      context.skip()
    }
  })

  test("per-machine: installs into Program Files, is detected, uninstalls", options, ({ expect, tmpDir }) =>
    withCleanMachine(PER_MACHINE, async () => {
      const { leftovers, newInProfile } = await installAndUninstallPerMachine(expect, tmpDir, PER_MACHINE)
      // without app-update.yml the installer keeps no copy of itself: nothing of the app is in the profile of SYSTEM, under any name
      expect(newInProfile, "new in the profile of SYSTEM").toEqual({ afterInstall: [], afterUninstall: [] })
      expect(leftovers).toEqual({ afterInstall: [], afterUninstall: [] })
    })
  )

  // Current behavior, recorded: with a publish configuration the installer keeps a copy of itself for electron-updater in the
  // %LOCALAPPDATA% of the account that runs it, which as SYSTEM is the profile of SYSTEM (in its SysWOW64 view: the installer is a
  // 32-bit process). The uninstaller leaves it there. No signed-in user's electron-updater can use it for a differential download.
  test("per-machine with a publish configuration: the installer copy stays in the SYSTEM profile", options, ({ expect, tmpDir }) =>
    withCleanMachine(PER_MACHINE_UPDATABLE, async () => {
      const { leftovers, newInProfile } = await installAndUninstallPerMachine(expect, tmpDir, PER_MACHINE_UPDATABLE)
      expect(leftovers.afterInstall.length, "the check of the profile of SYSTEM finds the installer copy").toBeGreaterThan(0)
      expect(leftovers).toMatchSnapshot()
      // the updater cache directory is the only thing the install adds to the profile of SYSTEM, and the only thing left after the uninstall
      const updaterCache = `\\${PER_MACHINE_UPDATABLE.name}-updater`
      expect(newInProfile.afterInstall.length, "the listing of the profile of SYSTEM finds the updater cache").toBeGreaterThan(0)
      expect(
        [...newInProfile.afterInstall, ...newInProfile.afterUninstall].filter(it => !it.endsWith(updaterCache)),
        "new in the profile of SYSTEM, besides the updater cache"
      ).toEqual([])
    })
  )

  // Current behavior, recorded: the default per-user installer run as SYSTEM installs into the profile of SYSTEM and registers in
  // the HKCU of SYSTEM, where no signed-in user sees it, and the Program Files detection rules do not find it. The checks of the
  // per-machine tests fail for it: the known-bad case of each.
  test("per-user (the default) as SYSTEM: installs into the SYSTEM profile", options, ({ expect, tmpDir }) =>
    withCleanMachine(PER_USER, async () => {
      const installer = await buildInstaller(expect, tmpDir, PER_USER)
      runAsSystemOk(expect, installer.file, ["/S"])

      const entries = uninstallEntries(PER_USER)
      const installedDirs = SYSTEM_PROFILES.map(profile => perUserInstallDir(PER_USER, profile.dir())).filter(dir => existsSync(appExe(dir, PER_USER)))
      expect(installedDirs.length, "installed once, into the profile of SYSTEM").toBe(1)
      expect(await hashFile(appExe(installedDirs[0], PER_USER))).toBe(installer.exeHash)
      for (const dirName of [PER_USER.name, PER_USER.productName]) {
        expect(existsSync(path.join(windowsProgramFiles(), dirName)), `nothing is installed in ${path.join(windowsProgramFiles(), dirName)}`).toBe(false)
      }
      const detection = detect(PER_USER, VERSION)
      expect({ systemProfile: systemProfileLeftovers(PER_USER), uninstallEntries: entries, detection }).toMatchSnapshot()

      // UninstallString is `"<uninstaller>" /currentuser`
      const uninstaller = uninstallerExe(installedDirs[0], PER_USER)
      runAsSystemOk(expect, uninstaller, ["/currentuser", "/S"])
      await waitUntil(() => isUninstalled(PER_USER, installedDirs[0]))
      expect(systemProfileLeftovers(PER_USER)).toEqual([])
      expect(uninstallEntries(PER_USER)).toEqual({ system: [], currentUser: [] })
    })
  )
})
