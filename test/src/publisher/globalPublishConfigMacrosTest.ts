import { AppInfo } from "app-builder-lib"
import type { Packager } from "app-builder-lib"
import { PublishManager } from "app-builder-lib/src/publish/PublishManager"
import { InvalidConfigurationError } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { afterEach, describe, test, vi } from "vitest"

// The root `publish` configuration is resolved without a platform packager (getGlobalPublishConfigurations) for the uploads of the
// artifacts `afterAllArtifactBuild` returns, and for `publish -f`. Its macros expand with the Packager's AppInfo, as in v26.
const publish = { provider: "generic", url: "https://example.com/${productName}/${name}/${version}/${arch}", channel: "${env.UPDATE_CHANNEL}" }

/** A Packager with its configuration loaded, and with the AppInfo a build creates when `withAppInfo` is set. */
function loadedPackager(withAppInfo: boolean, rootPublish: unknown = publish): Packager {
  const packager = {
    cancellationToken: new CancellationToken(),
    metadata: { name: "test-app", productName: "TestApp", version: "1.2.3" },
    config: { detectUpdateChannel: false, publish: rootPublish },
    onTargetsCreated: () => undefined,
    onAfterPack: () => undefined,
    onArtifactCreated: () => undefined,
    appInfoOrNull: null as AppInfo | null,
  }
  if (withAppInfo) {
    packager.appInfoOrNull = new AppInfo(packager as unknown as Packager, null)
  }
  return packager as unknown as Packager
}

describe("the root publish configuration resolved without a platform packager", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test("expands its macros with the Packager's AppInfo", async ({ expect }) => {
    vi.stubEnv("UPDATE_CHANNEL", "beta")

    const configs = await new PublishManager(loadedPackager(true), { publish: "always" }).getGlobalPublishConfigurations()

    // there is no arch: `/${arch}` is dropped, as in v26
    expect(configs).toEqual([{ provider: "generic", url: "https://example.com/TestApp/test-app/1.2.3", channel: "beta" }])
  })

  test("leaves ${os}, which only a platform defines, as written and resolves every entry", async ({ expect }) => {
    // GitHub releases next to a per-OS generic update feed: resolving one entry must not fail the others
    const github = { provider: "github", owner: "acme", repo: "app" }
    const rootPublish = [github, { provider: "generic", url: "https://updates.example.com/${os}/${version}" }]

    const configs = await new PublishManager(loadedPackager(true, rootPublish), { publish: "always" }).getGlobalPublishConfigurations()

    expect(configs).toEqual([github, { provider: "generic", url: "https://updates.example.com/${os}/1.2.3" }])
  })

  test("fails on a macro it cannot expand instead of passing it to the publisher as written", async ({ expect }) => {
    // a typo of `${version}`; an unset `${env.NAME}` or `${author}` without an author fail the same way, as on the platform path and in v26
    const rootPublish = { provider: "generic", url: "https://example.com/${verison}" }

    const resolving = new PublishManager(loadedPackager(true, rootPublish), { publish: "always" }).getGlobalPublishConfigurations()

    await expect(resolving).rejects.toThrow(InvalidConfigurationError)
    await expect(resolving).rejects.toThrow('cannot expand pattern "https://example.com/${verison}": macro verison is not defined')
  })

  test("leaves the values as they are without an AppInfo", async ({ expect }) => {
    const configs = await new PublishManager(loadedPackager(false), { publish: "always" }).getGlobalPublishConfigurations()

    expect(configs).toEqual([publish])
  })
})
