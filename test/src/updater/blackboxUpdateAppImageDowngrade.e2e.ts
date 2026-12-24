import { Arch } from "electron-builder"
import { TestContext } from "vitest"
import { APPIMAGE_VERSIONS, latestToolsetVersion } from "../../vitest-scripts/runtime-tests/generate-toolset-versions"
import { runDowngradeAndChannelSwitchTest } from "./blackboxUpdateDowngrade"
import { optionsForFlakyMultiHopE2E } from "./blackboxUpdateHelpers"

// autoUpdater.allowDowngrade and autoUpdater.channel on real AppImage updates (see runDowngradeAndChannelSwitchTest), with the newest
// appimage toolset only: the toolset takes no part in them. Runs in the AppImage docker image of the "Test e2e Auto Updater Linux" job
// appimage-update-downgrade (`./test/src/updater/test-specific-platforms.sh appimage`), for the host arch.
const arch = process.arch === "arm64" ? Arch.arm64 : Arch.x64

describe.heavy.ifLinux("linux", optionsForFlakyMultiHopE2E, () => {
  test.ifEnv(process.env.RUN_APP_IMAGE_TEST === "true")(`AppImage - downgrade and channel switch - ${Arch[arch]}`, optionsForFlakyMultiHopE2E, async (context: TestContext) => {
    await runDowngradeAndChannelSwitchTest(context, "AppImage", "appimage", arch, { appimage: latestToolsetVersion(APPIMAGE_VERSIONS) })
  })
})
