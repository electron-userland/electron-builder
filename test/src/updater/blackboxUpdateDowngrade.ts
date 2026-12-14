import { ToolsetConfig } from "app-builder-lib"
import { UpdateInfo } from "builder-util-runtime"
import { log } from "builder-util"
import { Arch } from "electron-builder"
import { copy, emptyDir, readdir, readFile } from "fs-extra"
import { load } from "js-yaml"
import path from "path"
import { TestContext } from "vitest"
import { launchAndWaitForQuit } from "../helpers/launchAppCrossPlatform"
import { NEW_VERSION_NUMBER, OLD_VERSION_NUMBER } from "../helpers/updaterTestUtil"
import { fixtureEnv, FixtureUpdaterKnobs } from "./blackboxFixtureEnv"
import { UPDATER_STORE_DIR_NAME } from "./blackboxInstallWindows"
import {
  ApplicationUpdatePaths,
  assertDifferentialDownload,
  expectInstalledVersion,
  expectRejectedUpdate,
  isDifferentialAfterFirstUpdate,
  isDifferentialOnFirstHop,
  runUpdateScenario,
  ScenarioContext,
  updateHop,
  withEmptyUpdaterCaches,
  writeServedUpdateConfig,
} from "./blackboxUpdateHelpers"
import { readEmbeddedUpdateConfig, readUpdateManifest } from "./signedManifestTestUtil"

// Downgrades and channel switches on real updates of the test app: autoUpdater.allowDowngrade, and autoUpdater.channel, whose setter
// turns allowDowngrade on (AppUpdater.ts). What the app did is read from what it installed and from the requests the feed recorded.

/** The stable version that is installed first; {@link OLD_VERSION_NUMBER} is the older stable version it is downgraded to. */
const STABLE_VERSION_NUMBER = NEW_VERSION_NUMBER
/** A version of the beta channel (its prerelease component makes electron-builder publish it as `beta*.yml` alone), newer than both stable ones. */
const BETA_VERSION_NUMBER = "1.0.2-beta.1"

/** The single channel file `<channel>*.yml` (`latest.yml`, `beta-linux.yml`, ...) in `dir` and the update info in it. */
async function readChannelFile(dir: string, channel: "latest" | "beta"): Promise<{ name: string; info: UpdateInfo }> {
  const names = (await readdir(dir)).filter(name => name.startsWith(channel) && name.endsWith(".yml"))
  if (names.length !== 1) {
    throw new Error(`Expected exactly one ${channel}*.yml in ${dir}, found: ${names.join(", ") || "none"}`)
  }
  return { name: names[0], info: load(await readFile(path.join(dir, names[0]), "utf8")) as UpdateInfo }
}

/** The channel file names of a build's output directory (`latest*.yml`, `beta*.yml`). */
async function channelFileNames(dist: ApplicationUpdatePaths): Promise<Array<string>> {
  return (await readdir(dist.dir)).filter(name => /^(latest|alpha|beta).*\.yml$/.test(name)).sort()
}

/**
 * An update check of the installed app that finds nothing to install: the app reads `channelFile` from the feed, reports that no update
 * is available, requests no update file, and the installed version stays.
 */
async function expectNoUpdate(ctx: ScenarioContext, installedVersion: string, channelFile: string, knobs: FixtureUpdaterKnobs): Promise<void> {
  const { expect, appPath, vm, updateConfigPath, packageManager } = ctx
  const { feed } = ctx.servers
  feed.clearRequests()
  const result = await launchAndWaitForQuit({
    appPath,
    vm,
    timeoutMs: 5 * 60 * 1000,
    updateConfigPath,
    expectedVersion: installedVersion,
    packageManagerToTest: packageManager,
    waitForExit: true,
    env: fixtureEnv(knobs),
  })
  log.info({ version: result.version, knobs }, "No-update launch completed")
  await feed.settled()
  await result.assert(() => {
    expect(result.version).toBe(installedVersion)
    // the fixture prints these on the update-not-available and update-downloaded events
    expect(result.stdout).toContain("Update not available")
    expect(result.stdout).not.toContain("Update downloaded")
    expect(result.stdout).not.toContain("Error in auto-updater")
    // the channel file alone: neither the update file nor its block map
    expect(feed.requests.map(it => it.pathname)).toEqual([`/${channelFile}`])
  })
  await expectInstalledVersion(ctx, installedVersion)
}

/**
 * Downgrade and channel switch end to end, with three builds: 1.0.1 (stable, installed first), 1.0.0 (stable, older) and 1.0.2-beta.1
 * (beta channel: published as `beta*.yml` alone). The feed serves one build at a time, since the test app's artifact names carry no version.
 *
 *   1. the feed serves 1.0.0: the app (1.0.1) does not downgrade by default
 *   2. ... nor with `channel = "latest"` followed by `allowDowngrade = false` (the channel setter turns allowDowngrade on)
 *   3. `allowDowngrade = true` installs the older 1.0.0
 *   4. the feed serves the beta build: with the default channel the app asks for `latest*.yml`, which is not there, and stays at 1.0.0
 *   5. `channel = "beta"` reads `beta*.yml` and installs 1.0.2-beta.1
 *   6. the feed serves 1.0.0 again, and the update config names the beta channel, as the app-update.yml embedded into the beta build
 *      does: the beta app asks for `beta*.yml` alone, which is not there, and stays at 1.0.2-beta.1
 *   7. `channel = "latest"` alone overrides the configured channel, reads `latest*.yml` and installs the older 1.0.0 (the beta user who
 *      goes back to the stable channel)
 *
 * The update config the launches read replaces the embedded app-update.yml, so up to step 5 it has no channel (as the stable builds
 * embed none) and from step 6 on it has the beta channel.
 *
 * The downloads are differential where the target allows it (see isDifferentialOnFirstHop and isDifferentialAfterFirstUpdate): a
 * downgrade takes the same download path as an upgrade.
 */
export async function runDowngradeAndChannelSwitchTest(
  context: TestContext,
  target: "AppImage" | "nsis",
  packageManager: string,
  arch: Arch,
  toolsets: ToolsetConfig
): Promise<void> {
  const channelFiles = { latest: "", beta: "" }
  // the stored and pending update files of an earlier test would be the base of the first differential download
  await withEmptyUpdaterCaches(() =>
    runUpdateScenario(context, {
      target,
      packageManager,
      arch,
      toolsets,
      tmpDirPrefix: "downgrade-channel-switch",
      builds: [{ version: STABLE_VERSION_NUMBER }, { version: OLD_VERSION_NUMBER }, { version: BETA_VERSION_NUMBER }],
      initialUpdateConfig: async outDirs => {
        const { expect } = context
        expect((await readUpdateManifest(outDirs[0].dir)).version).toBe(STABLE_VERSION_NUMBER)
        const latest = await readChannelFile(outDirs[1].dir, "latest")
        expect(latest.info.version).toBe(OLD_VERSION_NUMBER)
        // the prerelease component is the channel of the build: no latest*.yml next to beta*.yml
        const beta = await readChannelFile(outDirs[2].dir, "beta")
        expect(beta.info.version).toBe(BETA_VERSION_NUMBER)
        expect(await channelFileNames(outDirs[2])).toEqual([beta.name])
        channelFiles.latest = latest.name
        channelFiles.beta = beta.name
        // the updater cache that withEmptyUpdaterCaches empties (an AppImage embeds its app-update.yml, so the served config names it)
        return { updaterCacheDirName: UPDATER_STORE_DIR_NAME }
      },
      scenario: async ctx => {
        const { expect, outDirs, rootDirectory } = ctx
        const { feed } = ctx.servers
        // serves the update files of `outDirs[index]` alone; resets the served root first (see runKeyRotationTest)
        const serve = async (index: number) => {
          await emptyDir(rootDirectory)
          await copy(outDirs[index].dir, rootDirectory, { recursive: true, overwrite: true })
        }
        const requestedPaths = async () => {
          await feed.settled()
          return feed.requests.map(it => it.pathname)
        }

        // 1. and 2. The feed serves the older 1.0.0 (runUpdateScenario serves the second build).
        await expectNoUpdate(ctx, STABLE_VERSION_NUMBER, channelFiles.latest, {})
        await expectNoUpdate(ctx, STABLE_VERSION_NUMBER, channelFiles.latest, { channel: "latest", allowDowngrade: false })

        // 3. allowDowngrade installs the older version.
        await updateHop(expect, {
          ...ctx,
          fromVersion: STABLE_VERSION_NUMBER,
          toVersion: OLD_VERSION_NUMBER,
          env: fixtureEnv({ allowDowngrade: true }),
          assertLaunch: stdout => {
            if (isDifferentialOnFirstHop(target)) {
              assertDifferentialDownload(expect, stdout)
            }
          },
        })

        // 4. Only the beta channel has a newer version: the default channel does not see it.
        await serve(2)
        feed.clearRequests()
        await expectRejectedUpdate(ctx, { installedVersion: OLD_VERSION_NUMBER, expectedErrorCode: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", manifests: "unsigned" })
        expect(await requestedPaths()).toEqual([`/${channelFiles.latest}`])

        // 5. The switch to the beta channel installs its version.
        feed.clearRequests()
        await updateHop(expect, {
          ...ctx,
          fromVersion: OLD_VERSION_NUMBER,
          toVersion: BETA_VERSION_NUMBER,
          env: fixtureEnv({ channel: "beta" }),
          assertLaunch: stdout => {
            if (isDifferentialAfterFirstUpdate(target)) {
              assertDifferentialDownload(expect, stdout)
            }
          },
        })
        const betaRequests = await requestedPaths()
        expect(betaRequests).toContain(`/${channelFiles.beta}`)
        expect(betaRequests).not.toContain(`/${channelFiles.latest}`)

        // 6. The beta build embeds its channel (detectUpdateChannel), and the served config, which replaces the embedded one, now names
        // it too: the installed beta version reads the beta channel by default, and never sees the stable version.
        expect((await readEmbeddedUpdateConfig(outDirs[2].dir)).channel).toBe("beta")
        expect((await readEmbeddedUpdateConfig(outDirs[1].dir)).channel).toBeUndefined()
        await writeServedUpdateConfig(ctx.updateConfigPath, { ...ctx.serverConfig, channel: "beta" })
        await serve(1)
        feed.clearRequests()
        await expectRejectedUpdate(ctx, { installedVersion: BETA_VERSION_NUMBER, expectedErrorCode: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND", manifests: "unsigned" })
        expect(await requestedPaths()).toEqual([`/${channelFiles.beta}`])

        // 7. Setting the channel alone overrides the configured one and allows the downgrade to the stable version.
        feed.clearRequests()
        await updateHop(expect, {
          ...ctx,
          fromVersion: BETA_VERSION_NUMBER,
          toVersion: OLD_VERSION_NUMBER,
          env: fixtureEnv({ channel: "latest" }),
          assertLaunch: stdout => {
            if (isDifferentialAfterFirstUpdate(target)) {
              assertDifferentialDownload(expect, stdout)
            }
          },
        })
        const stableRequests = await requestedPaths()
        expect(stableRequests).toContain(`/${channelFiles.latest}`)
        expect(stableRequests).not.toContain(`/${channelFiles.beta}`)
      },
    })
  )
}
