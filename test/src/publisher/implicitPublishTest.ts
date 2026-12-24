import { Configuration } from "app-builder-lib"
import { createPublisher, implicitPublishTrigger, PlannedPublishSettings, PublishManager } from "app-builder-lib/src/publish/PublishManager"
import { InvalidConfigurationError } from "builder-util"
import { CancellationToken, PublishConfiguration } from "builder-util-runtime"
import { afterEach, beforeEach, describe, vi } from "vitest"

// A build is given a publish policy only by --publish or the publish option of build(). One that is given none, but has a provider to
// publish to and runs where a release is likely meant (a CI tag, an npm script named `release`, a CI build for GitHub or Bitbucket),
// is told that nothing is uploaded.

// what getCiTag, the npm script check and the provider inference read: cleared, so that the CI that runs these tests decides nothing
const ENV = [
  "TRAVIS_TAG",
  "APPVEYOR_REPO_TAG_NAME",
  "CIRCLE_TAG",
  "BITRISE_GIT_TAG",
  "CI_COMMIT_TAG",
  "BITBUCKET_TAG",
  "GITHUB_REF_TYPE",
  "GITHUB_REF_NAME",
  "npm_lifecycle_event",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "KEYGEN_TOKEN",
  "BITBUCKET_TOKEN",
]

beforeEach(() => {
  for (const name of ENV) {
    vi.stubEnv(name, undefined)
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const s3 = { provider: "s3", bucket: "updates" } as const

// a planned target with the target- and platform-level publish settings given (undefined: the level does not set publish)
function target(targetPublish?: unknown, platformPublish?: unknown): PlannedPublishSettings {
  return { targetPublish, platformPublish, isSnap: false }
}
const snap: PlannedPublishSettings = { targetPublish: undefined, platformPublish: undefined, isSnap: true }

describe("implicitPublishTrigger", () => {
  test("a CI tag, with a provider at the root", ({ expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    expect(implicitPublishTrigger("github", false, [target()])).toBe("CI tag v1.0.0")
  })

  test("a GitHub Actions tag build", ({ expect }) => {
    vi.stubEnv("GITHUB_REF_TYPE", "tag")
    vi.stubEnv("GITHUB_REF_NAME", "v1.0.0")
    expect(implicitPublishTrigger([s3], true, [target()])).toBe("CI tag v1.0.0")
  })

  test("an npm script named release", ({ expect }) => {
    vi.stubEnv("npm_lifecycle_event", "release")
    expect(implicitPublishTrigger(s3, false, [target()])).toBe('npm script "release"')
  })

  test.for([
    { title: "github", publish: "github" },
    { title: "bitbucket", publish: { provider: "bitbucket", owner: "o", slug: "s" } },
  ])("a CI build without a tag that publishes to $title (onTagOrDraft uploads there without a tag)", ({ publish }, { expect }) => {
    expect(implicitPublishTrigger([s3, publish], true, [target()])).toBe("CI build")
  })

  test("a CI build without a tag that publishes neither to GitHub nor to Bitbucket", ({ expect }) => {
    expect(implicitPublishTrigger([s3, { provider: "gitlab" }], true, [target()])).toBeNull()
  })

  test("no CI tag, no release script and not on CI", ({ expect }) => {
    vi.stubEnv("npm_lifecycle_event", "dist")
    expect(implicitPublishTrigger("github", false, [target()])).toBeNull()
  })

  test("a provider set only at the platform or target level of a planned target", ({ expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    expect(implicitPublishTrigger(undefined, false, [target(s3)])).toBe("CI tag v1.0.0")
    expect(implicitPublishTrigger(undefined, false, [target(undefined, [s3])])).toBe("CI tag v1.0.0")
  })

  test("only the targets the build plans count", ({ expect }) => {
    // a win.publish or nsis.publish of a build that plans no Windows target is not read: the planned targets have no publish settings
    expect(implicitPublishTrigger(undefined, true, [target()])).toBeNull()
    expect(implicitPublishTrigger(undefined, true, [target(), target(undefined, "github")])).toBe("CI build")
    expect(implicitPublishTrigger(undefined, false, [])).toBeNull()
  })

  test("publish: null at the first level that sets it selects no provider, also none by token", ({ expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    vi.stubEnv("GH_TOKEN", "token")
    expect(implicitPublishTrigger(undefined, true, [target(undefined, null)])).toBeNull()
    expect(implicitPublishTrigger("github", true, [target(null)])).toBeNull()
    expect(implicitPublishTrigger(null, true, [target()])).toBeNull()
    // a lower level that sets publish decides before a null above it
    expect(implicitPublishTrigger(null, false, [target(s3)])).toBe("CI tag v1.0.0")
  })

  test("a provider that a token selects when no level configures the publish of a planned target", ({ expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    expect(implicitPublishTrigger(undefined, false, [target()])).toBeNull()
    vi.stubEnv("GH_TOKEN", "token")
    expect(implicitPublishTrigger(undefined, false, [target()])).toBe("CI tag v1.0.0")
  })

  test("a token-selected GitHub provider on CI without a tag", ({ expect }) => {
    vi.stubEnv("GITHUB_TOKEN", "token")
    expect(implicitPublishTrigger(undefined, true, [target()])).toBe("CI build")
  })

  test("a token selects the provider of a planned target that no level configures, beside one that is configured", ({ expect }) => {
    vi.stubEnv("GH_TOKEN", "token")
    expect(implicitPublishTrigger(undefined, true, [target(s3)])).toBeNull()
    expect(implicitPublishTrigger(undefined, true, [target(s3), target()])).toBe("CI build")
  })

  test("a configured provider is not replaced by the one a token selects", ({ expect }) => {
    vi.stubEnv("GH_TOKEN", "token")
    expect(implicitPublishTrigger(s3, true, [target()])).toBeNull()
  })

  test("a generic server receives no uploads", ({ expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    vi.stubEnv("npm_lifecycle_event", "release")
    expect(implicitPublishTrigger({ provider: "generic", url: "https://example.com/updates" }, true, [target()])).toBeNull()
  })

  // a snap target publishes to the Snap Store unless snapcraft.publish names its providers, also when the root sets publish: null
  test.for([
    { title: "no publish configuration", publish: undefined },
    { title: "root publish: null", publish: null },
    { title: "only a generic server", publish: { provider: "generic", url: "https://example.com/updates" } },
  ])("a planned snap target publishes to the Snap Store with $title", ({ publish }, { expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
    expect(implicitPublishTrigger(publish, false, [target()])).toBeNull()
    expect(implicitPublishTrigger(publish, false, [target(), snap])).toBe("CI tag v1.0.0")
  })

  test("a planned snap target in an npm script named release, and on CI without a tag (onTagOrDraft skips the Snap Store)", ({ expect }) => {
    vi.stubEnv("GH_TOKEN", "token")
    expect(implicitPublishTrigger(undefined, true, [snap])).toBeNull()
    vi.stubEnv("npm_lifecycle_event", "release")
    expect(implicitPublishTrigger(undefined, true, [snap])).toBe('npm script "release"')
  })
})

describe("the check of a build", () => {
  beforeEach(() => {
    for (const name of ["GITHUB_BASE_REF", "TRAVIS_PULL_REQUEST", "CIRCLE_PULL_REQUEST", "BITRISE_PULL_REQUEST", "APPVEYOR_PULL_REQUEST_NUMBER", "PUBLISH_FOR_PULL_REQUEST"]) {
      vi.stubEnv(name, undefined)
    }
    vi.stubEnv("CI_COMMIT_TAG", "v1.0.0")
  })

  // a Packager as build() hands it to the PublishManager: the configuration is loaded when the build starts, and only the check reads it
  // at build start when the build does not publish (no afterAllArtifactBuild to prepare, no planned targets to preflight)
  function stubPackager() {
    let config: Configuration | null = null
    let configReads = 0
    let targetsCreated: (plan: ReadonlyArray<unknown>) => Promise<void> = () => Promise.resolve()
    const packager = {
      get config() {
        configReads++
        if (config == null) {
          throw new Error("the configuration is loaded when the build starts")
        }
        return config
      },
      onTargetsCreated: (handler: typeof targetsCreated) => {
        targetsCreated = handler
      },
      onAfterPack: () => undefined,
      onArtifactCreated: () => undefined,
    }
    return {
      packager: packager as any,
      configReads: () => configReads,
      buildStart: (loaded: Configuration) => {
        config = loaded
        return targetsCreated([])
      },
    }
  }

  test("without a publish policy runs at build start, once the configuration is loaded", async ({ expect }) => {
    const { packager, configReads, buildStart } = stubPackager()
    const manager = new PublishManager(packager, {}, new CancellationToken())
    expect(manager.isPublish).toBe(false)
    expect(configReads()).toBe(0)
    await buildStart({ publish: "github" })
    expect(configReads()).toBeGreaterThan(0)
  })

  test.for([
    { title: "a build with --publish never", publish: "never", pullRequestBase: undefined },
    { title: "a pull-request build", publish: undefined, pullRequestBase: "main" },
  ] as const)("is skipped for $title", async ({ publish, pullRequestBase }, { expect }) => {
    vi.stubEnv("GITHUB_BASE_REF", pullRequestBase)
    const { packager, configReads, buildStart } = stubPackager()
    new PublishManager(packager, { publish }, new CancellationToken())
    await buildStart({ publish: "github" })
    expect(configReads()).toBe(0)
  })
})

describe("a publish provider named like a publish policy", () => {
  const context = { cancellationToken: new CancellationToken(), progress: null }

  test.for(["always", "onTag", "onTagOrDraft", "never"])("%s fails with the policy option it stands for", async (provider, { expect }) => {
    const creating = createPublisher(context, "1.0.0", { provider } as unknown as PublishConfiguration, {}, { buildResourcesDir: __dirname } as any)
    await expect(creating).rejects.toThrow(InvalidConfigurationError)
    await expect(creating).rejects.toThrow(
      `"${provider}" is a publish policy, not a publish provider: pass --publish ${provider} on the command line, or the publish option of build().`
    )
    await expect(creating).rejects.toThrow("https://www.electron.build/docs/migration/v27-build-changes#implicit-publish-removed")
  })

  test("a custom provider whose name is not a publish policy is looked up in the build resources", async ({ expect }) => {
    await expect(createPublisher(context, "1.0.0", { provider: "nonexistent" } as unknown as PublishConfiguration, {}, { buildResourcesDir: __dirname } as any)).rejects.toThrow(
      'Cannot find module for publisher "nonexistent"'
    )
  })
})
