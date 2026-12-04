import { AppInfo } from "app-builder-lib"
import type { Packager } from "app-builder-lib"
import { PublishManager } from "app-builder-lib/src/publish/PublishManager"
import { InvalidConfigurationError } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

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

// The files `afterAllArtifactBuild` returns are uploaded with the root `publish` after packaging, while the platform uploads may still run.
describe("the root publish configuration at build start", () => {
  beforeEach(() => {
    // on pull_request CI runs, isPullRequest() would otherwise turn `publish: "always"` into a non-publishing build
    vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", "true")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  /** Runs the handler a build runs once its targets are planned, before anything is packed, by default for a root `publish` with a typo of `${version}`. */
  function buildStart(
    publishPolicy: "always" | "never",
    afterAllArtifactBuild: unknown,
    rootPublish: unknown = { provider: "s3", bucket: "updates", path: "${verison}" }
  ): Promise<void> {
    const packager = loadedPackager(true, rootPublish) as any
    packager.config.afterAllArtifactBuild = afterAllArtifactBuild
    let targetsCreated: (plan: ReadonlyArray<unknown>) => Promise<void> = () => Promise.resolve()
    packager.onTargetsCreated = (handler: typeof targetsCreated) => {
      targetsCreated = handler
    }
    new PublishManager(packager, { publish: publishPolicy })
    return targetsCreated([])
  }

  test("fails a publishing build with afterAllArtifactBuild on a macro that cannot be expanded", async ({ expect }) => {
    const starting = buildStart("always", () => [])

    await expect(starting).rejects.toThrow(InvalidConfigurationError)
    await expect(starting).rejects.toThrow('cannot expand pattern "${verison}": macro verison is not defined')
    // the error says why the root `publish` is read at build start, and keeps the code of the macro error
    await expect(starting).rejects.toThrow("expanded at build start when the build publishes and afterAllArtifactBuild is set")
    await expect(starting).rejects.toMatchObject({ code: "ERR_ELECTRON_BUILDER_MACRO_NOT_DEFINED" })
  })

  test("leaves the root publish configuration as written for the platforms that resolve it", async ({ expect }) => {
    const rootPublish = { provider: "s3", bucket: "updates", path: "${version}/${os}" }

    await buildStart("always", () => [], rootPublish)

    expect(rootPublish).toEqual({ provider: "s3", bucket: "updates", path: "${version}/${os}" })
  })

  test.for([
    { title: "a build that does not publish", publishPolicy: "never", afterAllArtifactBuild: () => [] },
    { title: "a publishing build without afterAllArtifactBuild", publishPolicy: "always", afterAllArtifactBuild: undefined },
  ] as const)("is not expanded for $title", async ({ publishPolicy, afterAllArtifactBuild }, { expect }) => {
    await expect(buildStart(publishPolicy, afterAllArtifactBuild)).resolves.toBeUndefined()
  })
})
