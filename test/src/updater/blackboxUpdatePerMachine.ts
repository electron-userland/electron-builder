import { ToolsetConfig } from "app-builder-lib"
import { ELECTRON_BUILDER_NS_UUID } from "app-builder-lib/src/targets/win/nsis/progId"
import { UUID } from "builder-util-runtime"
import { Arch } from "electron-builder"
import { copy, emptyDir, existsSync } from "fs-extra"
import path from "path"
import { ExpectStatic, TestContext } from "vitest"
import { NEW_VERSION_NUMBER, OLD_VERSION_NUMBER } from "../helpers/updaterTestUtil"
import { isElevatedWindowsSession } from "../helpers/windowsSignedFixture"
import {
  NSIS_INSTALLER_IMAGE_NAME,
  readInstalledPackageType,
  resetWindowsNativeInstall,
  readWindowsRegistryValue,
  UPDATER_STORE_DIR_NAME,
  waitForWindowsProcessExit,
  windowsPerMachineInstallDir,
  windowsPerUserInstallDir,
} from "./blackboxInstallWindows"
import { assertDifferentialDownload, runUpdateScenario, testAppConfiguration, THIRD_VERSION_NUMBER, updateHop, withEmptyUpdaterCaches } from "./blackboxUpdateHelpers"
import { readUpdateManifest } from "./signedManifestTestUtil"

/** `nsis.guid` of the test app, which has none configured: derived from its appId (NsisTarget.appGuid). */
const TEST_APP_GUID = UUID.v5(testAppConfiguration(OLD_VERSION_NUMBER, null).appId!, ELECTRON_BUILDER_NS_UUID)
const INSTALL_REGISTRY_KEY = `Software\\${TEST_APP_GUID}`
const UNINSTALL_REGISTRY_KEY = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${TEST_APP_GUID}`

/**
 * The per-machine installation of `version`: the app is in Program Files and registered for all users (HKLM) with that version, and
 * nothing of it is in the per-user install folder or registered for the current user (HKCU).
 */
function expectPerMachineInstallation(expect: ExpectStatic, appPath: string, version: string): void {
  const installDir = windowsPerMachineInstallDir()
  expect(path.dirname(appPath)).toBe(installDir)
  expect(existsSync(appPath), `${appPath} exists`).toBe(true)
  const perUserApp = path.join(windowsPerUserInstallDir(), path.basename(appPath))
  expect(existsSync(perUserApp), `${perUserApp} exists`).toBe(false)

  const uninstaller = path.join(installDir, "Uninstall TestApp.exe")
  expect(existsSync(uninstaller), `${uninstaller} exists`).toBe(true)
  const registered = (root: "HKLM" | "HKCU") => ({
    installLocation: readWindowsRegistryValue(`${root}\\${INSTALL_REGISTRY_KEY}`, "InstallLocation"),
    displayName: readWindowsRegistryValue(`${root}\\${UNINSTALL_REGISTRY_KEY}`, "DisplayName"),
    displayVersion: readWindowsRegistryValue(`${root}\\${UNINSTALL_REGISTRY_KEY}`, "DisplayVersion"),
    uninstallString: readWindowsRegistryValue(`${root}\\${UNINSTALL_REGISTRY_KEY}`, "UninstallString"),
  })
  expect(registered("HKLM")).toEqual({
    installLocation: installDir,
    displayName: `TestApp ${version}`,
    displayVersion: version,
    uninstallString: `"${uninstaller}" /allusers`,
  })
  expect(registered("HKCU")).toEqual({ installLocation: null, displayName: null, displayVersion: null, uninstallString: null })
}

/**
 * Per-machine NSIS update cycle (`nsis.perMachine: true`, one-click) on native Windows, over two hops:
 *   - 1.0.0 is installed silently into Program Files and registered in HKLM
 *   - the installed app's electron-updater installs 1.0.1 (a full download: nothing is cached after a fresh install, see
 *     isDifferentialOnFirstHop), then 1.0.2 with a differential download against the installer and block map the first update left
 *   - after each hop the new version runs from the same Program Files folder, and the same HKLM uninstall entry carries its version
 *
 * Runs in an elevated session only (skipped otherwise), as on the GitHub-hosted Windows runners, where every process has
 * administrator rights and UAC never prompts. There the app can modify its own install folder, so electron-updater does not use
 * elevate.exe (NsisUpdater.elevationRefusal) and starts the installer directly, with the rights of the app. NOT covered: the
 * standard-user path, where electron-updater starts the installer through elevate.exe and Windows asks for the name and password of
 * an administrator, which somebody has to enter. Also NOT covered: an install by another account than the one that runs
 * the app (another administrator, or SYSTEM as deployment tools use). The installer keeps its copy for differential updates in the
 * profile of the account it runs as (seen on the runner: `%LOCALAPPDATA%\testapp-updater\installer.exe` of the installing administrator,
 * `C:\Windows\SysWOW64\config\systemprofile\AppData\Local\testapp-updater\installer.exe` for SYSTEM), so the account that runs the app
 * has none; here both are the same account.
 */
export async function runNsisPerMachineUpdateTest(context: TestContext, toolsets: ToolsetConfig): Promise<void> {
  if (!(await isElevatedWindowsSession())) {
    console.warn("cannot install per machine: the session is not elevated")
    context.skip()
    return
  }
  // expectPerMachineInstallation asserts that nothing is installed per user. The per-machine installer uninstalls a registered per-user
  // TestApp itself, but not the files of one that an earlier per-user test left without its uninstaller and registry entries
  await resetWindowsNativeInstall(NSIS_INSTALLER_IMAGE_NAME, [windowsPerUserInstallDir()])
  await withEmptyUpdaterCaches(() =>
    runUpdateScenario(context, {
      target: "nsis",
      packageManager: "",
      arch: Arch.x64,
      toolsets,
      extraConfig: { nsis: { perMachine: true } },
      tmpDirPrefix: "nsis-per-machine",
      builds: [{ version: OLD_VERSION_NUMBER }, { version: NEW_VERSION_NUMBER }, { version: THIRD_VERSION_NUMBER }],
      initialUpdateConfig: async outDirs => {
        // a per-machine build tells electron-updater that its installer needs administrator rights
        for (const dist of outDirs) {
          context.expect((await readUpdateManifest(dist.dir)).files[0].isAdminRightsRequired).toBe(true)
        }
        return {}
      },
      scenario: async ctx => {
        const { expect, appPath, outDirs, rootDirectory } = ctx
        expect(ctx.serverConfig.updaterCacheDirName).toBe(UPDATER_STORE_DIR_NAME)
        const expectInstalled = async (version: string) => {
          // the version probe can see the new app before the installer has written the registry and resources/package-type
          await waitForWindowsProcessExit(NSIS_INSTALLER_IMAGE_NAME)
          expect(await readInstalledPackageType(appPath)).toBe("nsis")
          expectPerMachineInstallation(expect, appPath, version)
        }
        const assertInstallerStart = (stdout: string) => {
          // elevated session: the installer is started directly, not through elevate.exe (see above)
          // logged only when isAdminRightsRequired reached the installer start: without it, the same direct start is not explained
          expect(stdout).toContain("isAdminRightsRequired is set to true, but elevate.exe is not used (")
          expect(stdout).toMatch(/Executing: .*\\pending\\TestApp Setup\.exe with args: --updated,\/S/i)
          expect(stdout).not.toMatch(/Executing: .*\\elevate\.exe with args/i)
        }

        await expectInstalled(OLD_VERSION_NUMBER)

        await updateHop(expect, { ...ctx, fromVersion: OLD_VERSION_NUMBER, toVersion: NEW_VERSION_NUMBER, assertLaunch: assertInstallerStart })
        await expectInstalled(NEW_VERSION_NUMBER)

        // serves the third build alone; resets the served root first (see runKeyRotationTest)
        await emptyDir(rootDirectory)
        await copy(outDirs[2].dir, rootDirectory, { recursive: true, overwrite: true })
        await updateHop(expect, {
          ...ctx,
          fromVersion: NEW_VERSION_NUMBER,
          toVersion: THIRD_VERSION_NUMBER,
          assertLaunch: stdout => {
            assertInstallerStart(stdout)
            assertDifferentialDownload(expect, stdout)
          },
        })
        await expectInstalled(THIRD_VERSION_NUMBER)
      },
    })
  )
}
