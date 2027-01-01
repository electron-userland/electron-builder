import { vi } from "vitest"

// the test app links this repository's electron-updater, which has the TarGzUpdater but keeps the version of the last release until the next one
vi.mock("app-builder-lib/src/util/electronUpdaterCompatibility", async importOriginal => {
  const { readFileSync } = await import("fs")
  const actual = await importOriginal<typeof import("app-builder-lib/src/util/electronUpdaterCompatibility")>()
  const { version } = JSON.parse(readFileSync(new URL("../../../packages/electron-updater/package.json", import.meta.url), "utf8"))
  return { ...actual, TAR_GZ_UPDATER_MIN_UPDATER_RELEASE: version }
})

import { Arch } from "electron-builder"
import { copy } from "fs-extra"
import { existsSync, readdirSync, readFileSync } from "fs"
import path from "path"
import { TestContext } from "vitest"
import { NEW_VERSION_NUMBER, OLD_VERSION_NUMBER } from "../helpers/updaterTestUtil"
import { installLinux } from "./blackboxInstallLinux"
import { ApplicationUpdatePaths, doBuild, embeddedCacheDirConfig, optionsForFlakyE2E, runTestWithinServer, updateHop } from "./blackboxUpdateHelpers"
import { readUpdateManifest } from "./signedManifestTestUtil"

/** The relaunched app writes this, see AUTO_UPDATER_TEST_RELAUNCH_MARKER in the fixture app. */
interface RelaunchMarker {
  readonly version: string
  readonly argv: Array<string>
  readonly previousRemoved: boolean
}

async function waitForMarker(file: string): Promise<RelaunchMarker | null> {
  const deadline = Date.now() + 2 * 60 * 1000
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, "utf8"))
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return null
}

/**
 * The tar.gz update (linux.tarGzAutoUpdate, electron-updater's TarGzUpdater) of an app a user extracted into a folder of their own:
 * 1.0.0 downloads 1.0.1 and quits with quitAndInstall({ isForceRunAfter: true }); the swap helper replaces the install once it exited and
 * relaunches 1.0.1 with --updated, whose updater removes the previous version (<install>.old). Runs in the AppImage docker image of the
 * "Test e2e Auto Updater Linux" job targz-update, which has the libraries Electron needs.
 */
async function runTarGzUpdateTest(context: TestContext): Promise<void> {
  const { expect, tmpDir } = context
  const outDirs: Array<ApplicationUpdatePaths> = []
  // the default range: the shared configuration of these tests sets one that includes electron-updater 6
  await doBuild(expect, outDirs, "tar.gz", Arch.x64, tmpDir, false, { linux: { tarGzAutoUpdate: true, electronUpdaterCompatibility: ">=7" } })
  const [oldApp, newApp] = outDirs

  const manifest = await readUpdateManifest(newApp.dir)
  expect(manifest.version).toBe(NEW_VERSION_NUMBER)
  expect(manifest.files.map(it => it.url)).toEqual(["TestApp.tar.gz"])

  const appPath = installLinux("tar.gz", oldApp.dir)
  const installRoot = path.dirname(appPath)
  expect(readFileSync(path.join(installRoot, "resources", "package-type"), "utf8")).toBe("tar.gz")
  const marker = path.join(oldApp.dir, "relaunched.json")

  await runTestWithinServer(
    async (rootDirectory: string, updateConfigPath: string) => {
      await copy(newApp.dir, rootDirectory, { recursive: true, overwrite: true })
      await updateHop(expect, {
        appPath,
        vm: undefined,
        updateConfigPath,
        packageManager: "tar.gz",
        fromVersion: OLD_VERSION_NUMBER,
        toVersion: NEW_VERSION_NUMBER,
        env: { AUTO_UPDATER_TEST_FORCE_RUN_AFTER: "true", AUTO_UPDATER_TEST_RELAUNCH_MARKER: marker },
      })
    },
    undefined,
    await embeddedCacheDirConfig(oldApp.dir)
  )

  const relaunched = await waitForMarker(marker)
  expect(relaunched).toEqual({ version: NEW_VERSION_NUMBER, argv: expect.arrayContaining(["--no-sandbox", "--updated"]), previousRemoved: true })
  expect(existsSync(`${installRoot}.old`)).toBe(false)
  // the swap helper removed its staging directory
  expect(readdirSync(path.dirname(installRoot)).filter(it => it.startsWith(".TestApp.update-"))).toEqual([])
}

describe.heavy.ifLinux("linux", optionsForFlakyE2E, () => {
  test.ifEnv(process.env.RUN_TAR_GZ_UPDATE_TEST === "true" && process.arch === "x64")(
    "tar.gz - update, relaunch and remove the previous version - x64",
    optionsForFlakyE2E,
    async (context: TestContext) => {
      await runTarGzUpdateTest(context)
    }
  )
})
